import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ action: vi.fn(), warning: vi.fn(), audit: vi.fn(), approval: { synthetic: true } }));
vi.mock("vscode", () => ({ window: { showWarningMessage: state.warning } }));
vi.mock("../../account/accountAudit", () => ({ auditAccountEvent: state.audit }));
vi.mock("../../account/profiles", () => ({
  switchProfile: state.action, updateProfile: state.action, getActiveProfileSlug: () => "synthetic-private-slot",
  captureProfileUpdate: () => ({ ok: true, data: state.approval }), listProfiles: () => [],
}));
import { switchProfileWithConfirmation, updateProfileWithConfirmation } from "../profileActions";
beforeEach(() => { vi.resetAllMocks(); state.action.mockReturnValue({ ok: false, error: "identity-unverified" }); });
// Only "Update snapshot" asks to confirm an unverified identity; a switch
// never does (the engine captures the outgoing login only once its owner is
// certain, otherwise it refuses with identity-settling).
describe("identity confirmation audit", () => {
  it("marks explicit cancellation without retrying the transaction", async () => {
    const result = await updateProfileWithConfirmation("target");
    expect(result).toMatchObject({ ok: false, cancelled: true });
    expect(state.action).toHaveBeenCalledTimes(1);
    expect(state.audit.mock.calls.map((c) => c[0])).toEqual(["identity_confirmation_requested", "identity_confirmation_cancelled"]);
    expect(JSON.stringify(state.audit.mock.calls)).not.toContain("synthetic-private-slot");
  });
  it("records acceptance then retries with the captured approval", async () => {
    state.warning.mockResolvedValue("Confirm same account");
    state.action.mockReturnValueOnce({ ok: false, error: "identity-unverified" }).mockReturnValueOnce({ ok: true, data: {} });
    expect(await updateProfileWithConfirmation("target")).toEqual({ ok: true, data: {} });
    expect(state.action).toHaveBeenLastCalledWith("target", state.approval);
    expect(state.audit.mock.calls.map((c) => c[0])).toEqual(["identity_confirmation_requested", "identity_confirmation_accepted"]);
  });
  it("switches with the slug alone and never prompts or audits a confirmation", async () => {
    state.action.mockReturnValue({ ok: false, error: "identity-settling", detail: "Try again in a few seconds" });
    expect(await switchProfileWithConfirmation("target")).toEqual({ ok: false, error: "identity-settling", detail: "Try again in a few seconds" });
    expect(state.action).toHaveBeenCalledTimes(1);
    expect(state.action).toHaveBeenCalledWith("target");
    expect(state.warning).not.toHaveBeenCalled();
    expect(state.audit).not.toHaveBeenCalled();
  });
});
