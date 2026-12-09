/** Explicit account binding for opaque tokens whose lineage cannot be established locally. */
import * as vscode from "vscode";
import { auditAccountEvent } from "../account/accountAudit";
import { readCredentials } from "../account/credentials";
import {
  captureProfileUpdate, getActiveProfileSlug, listProfiles, liveOwnerSlug, repairLiveIdentity, switchProfile, updateProfile,
  type ProfileResult, type ProfileUpdateApproval, type SavedProfile,
} from "../account/profiles";

type ConfirmedProfileResult = ProfileResult<SavedProfile> & { cancelled?: true };

async function runWithConfirmation(
  action: (approval?: ProfileUpdateApproval) => ProfileResult<SavedProfile>,
  account: () => string | null,
): Promise<ConfirmedProfileResult> {
  const result = action();
  if (result.ok || result.error !== "identity-unverified") return result;
  const slug = account();
  if (!slug) return result;
  const captured = captureProfileUpdate(slug);
  if (!captured.ok) return captured;
  const profile = listProfiles().find((item) => item.slug === slug);
  auditAccountEvent("identity_confirmation_requested", { stage: "identity_confirmation" });
  const choice = await vscode.window.showWarningMessage(
    `Save the changed login as ${profile?.email || profile?.label || slug}?`,
    { modal: true, detail: "The login tokens changed moments ago, so Manager cannot yet tell whether Claude refreshed this account or you signed into another one. The displayed account name comes from local files and may be stale. Finish any login in progress. Continue only if you know this is the same account you saved here; otherwise cancel and save the new account separately." },
    "Confirm same account",
  );
  if (choice !== "Confirm same account") {
    auditAccountEvent("identity_confirmation_cancelled", { stage: "identity_confirmation", reason: "user_cancelled" });
    return { ok: false, error: "identity-unverified", cancelled: true, detail: "Cancelled. The saved account was not changed." };
  }
  auditAccountEvent("identity_confirmation_accepted", { stage: "identity_confirmation" });
  return action(captured.data);
}

export function updateProfileWithConfirmation(slug: string): Promise<ConfirmedProfileResult> {
  return runWithConfirmation((approval) => updateProfile(slug, approval), () => slug);
}
/**
 * Switch, asking only when the engine cannot prove whose login is live
 * (`identity-unverified`): the outgoing tokens must be saved to the right
 * account before they are replaced, and only the user knows which it is.
 *
 * Two candidates exist when the last proven owner of the live login (the
 * recorded owner) differs from the account ~/.claude.json names: either a Claude process
 * rewrote the file with a stale account (repair it, keep the tokens) or the
 * user signed in as the other account (save the login there). One
 * candidate: the usual "same account?" confirmation.
 */
export async function switchProfileWithConfirmation(slug: string): Promise<ConfirmedProfileResult> {
  const first = switchProfile(slug);
  if (first.ok || first.error !== "identity-unverified") return first;
  const live = readCredentials();
  const named = getActiveProfileSlug();
  if (!live || !named) return first;
  const owner = liveOwnerSlug();
  const profiles = listProfiles();
  const nameOf = (s: string): string => {
    const p = profiles.find((item) => item.slug === s);
    return p?.email || p?.label || s;
  };

  let resolved: ConfirmedProfileResult;
  if (owner && owner !== named && profiles.some((p) => p.slug === owner)) {
    auditAccountEvent("identity_confirmation_requested", { stage: "identity_confirmation" });
    const same = nameOf(owner) === nameOf(named);
    const repair = `It is ${nameOf(owner)}${same ? ` (${owner})` : ""}`;
    const relogin = `It is ${nameOf(named)}${same ? ` (${named})` : ""}`;
    const choice = await vscode.window.showWarningMessage(
      "Which account is signed in to Claude right now?",
      {
        modal: true,
        detail: `The last login Manager could prove was ${nameOf(owner)}, and the sign-in tokens have changed since, but Claude's settings file now names ${nameOf(named)}. ` +
          `If you did not sign in again, another Claude window most likely rewrote the file: choose ${nameOf(owner)} and Manager puts the right account name back. ` +
          `If you signed in as ${nameOf(named)}, choose that, and the login is saved there. No account is switched until this is answered.`,
      },
      repair,
      relogin,
    );
    if (choice === repair) {
      auditAccountEvent("identity_confirmation_accepted", { stage: "identity_confirmation" });
      resolved = repairLiveIdentity(owner, live.hash);
    } else if (choice === relogin) {
      auditAccountEvent("identity_confirmation_accepted", { stage: "identity_confirmation" });
      const captured = captureProfileUpdate(named);
      resolved = captured.ok ? updateProfile(named, captured.data) : captured;
    } else {
      auditAccountEvent("identity_confirmation_cancelled", { stage: "identity_confirmation", reason: "user_cancelled" });
      return { ok: false, error: "identity-unverified", cancelled: true, detail: "Cancelled. No account was switched and no saved login was changed." };
    }
  } else {
    resolved = await updateProfileWithConfirmation(named);
  }
  if (!resolved.ok) return resolved;
  // The outgoing login is now saved to the account the user named.
  return switchProfile(slug);
}
