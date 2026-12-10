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
  first: ProfileResult<SavedProfile> = action(),
): Promise<ConfirmedProfileResult> {
  const result = first;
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

/**
 * Save the live login into `slug` (the account ~/.claude.json names),
 * asking only when the engine cannot prove whose login it is
 * (`identity-unverified`). Every caller (the Update button, "log in as a new
 * account", the switch below) gets the same question: when the last proven
 * owner of the live login is another saved account, the two-choice
 * "Which account is signed in?" — never a one-account "same account?" that
 * would file the owner's tokens under the stale name.
 */
export async function updateProfileWithConfirmation(slug: string): Promise<ConfirmedProfileResult> {
  const first = updateProfile(slug);
  if (first.ok || first.error !== "identity-unverified") return first;
  if (getActiveProfileSlug() === slug) {
    const asked = await askWhichAccount(slug, "update");
    if (asked) return asked;
  }
  return runWithConfirmation((approval) => updateProfile(slug, approval), () => slug, first);
}

/**
 * Switch, asking only when the engine cannot prove whose login is live
 * (`identity-unverified`): the outgoing tokens must be saved to the right
 * account before they are replaced, and only the user knows which it is.
 */
export async function switchProfileWithConfirmation(slug: string): Promise<ConfirmedProfileResult> {
  const first = switchProfile(slug);
  if (first.ok || first.error !== "identity-unverified") return first;
  const named = getActiveProfileSlug();
  if (!readCredentials() || !named) return first;
  const asked = await askWhichAccount(named, "switch");
  const resolved = asked ?? await updateProfileWithConfirmation(named);
  if (!resolved.ok) return resolved;
  // The outgoing login is now saved to the account the user named.
  return switchProfile(slug);
}

/**
 * Two candidates exist when the last proven owner of the live login (the
 * recorded owner) differs from the account ~/.claude.json names (`named`):
 * either a Claude process rewrote the file with a stale account (repair it,
 * keep the tokens) or the user signed in as the other account (save the
 * login there). Null when there is only one candidate.
 */
async function askWhichAccount(named: string, context: "switch" | "update"): Promise<ConfirmedProfileResult | null> {
  const live = readCredentials();
  const owner = liveOwnerSlug();
  const profiles = listProfiles();
  if (!live || !owner || owner === named || !profiles.some((p) => p.slug === owner)) return null;
  const nameOf = (s: string): string => {
    const p = profiles.find((item) => item.slug === s);
    return p?.email || p?.label || s;
  };
  // Bind both answers to the login shown now: repair re-checks live.hash
  // under the locks, and the re-login save uses an approval captured
  // before asking, so a /login finished while the question is open is
  // refused (stale-confirmation) instead of filed under either account.
  const capturedNamed = captureProfileUpdate(named);
  auditAccountEvent("identity_confirmation_requested", { stage: "identity_confirmation" });
  const same = nameOf(owner) === nameOf(named);
  const repair = `It is ${nameOf(owner)}${same ? ` (${owner})` : ""}`;
  const relogin = `It is ${nameOf(named)}${same ? ` (${named})` : ""}`;
  const choice = await vscode.window.showWarningMessage(
    "Which account is signed in to Claude right now?",
    {
      modal: true,
      detail: `The last login Manager could prove was ${nameOf(owner)}, and the sign-in tokens have changed since, but Claude's settings file now names ${nameOf(named)}. ` +
        `If nobody signed in again, another Claude window most likely rewrote the file: choose ${nameOf(owner)} and Manager puts the right account name back. ` +
        `If you (or another tool) signed in as ${nameOf(named)}, choose that, and the login is saved there.` +
        planHint(live.raw, profiles, owner, named, nameOf) +
        ` Not sure? Cancel and run /status in Claude to see which account is signed in: the answer replaces that account's saved login.` +
        (context === "switch" ? " No account is switched until this is answered." : ""),
    },
    repair,
    relogin,
  );
  if (choice === repair) {
    auditAccountEvent("identity_confirmation_accepted", { stage: "identity_confirmation" });
    return repairLiveIdentity(owner, live.hash);
  }
  if (choice === relogin) {
    auditAccountEvent("identity_confirmation_accepted", { stage: "identity_confirmation" });
    if (!capturedNamed.ok) return capturedNamed;
    return capturedNamed.data.liveHash === live.hash
      ? updateProfile(named, capturedNamed.data)
      : { ok: false, error: "stale-confirmation", detail: "The login changed while the question was open. Nothing was changed; try again." };
  }
  auditAccountEvent("identity_confirmation_cancelled", { stage: "identity_confirmation", reason: "user_cancelled" });
  return {
    ok: false, error: "identity-unverified", cancelled: true,
    detail: context === "switch"
      ? "Cancelled. No account was switched and no saved login was changed."
      : "Cancelled. No saved login was changed.",
  };
}

/** The plan in a credentials blob (e.g. "max"), or "" when absent. */
function planOf(credsRaw: string): string {
  try {
    const plan = (JSON.parse(credsRaw) as { claudeAiOauth?: { subscriptionType?: unknown } }).claudeAiOauth?.subscriptionType;
    return typeof plan === "string" ? plan : "";
  } catch {
    return "";
  }
}

/** A hint when the live login's plan matches only one of the two candidates. */
function planHint(
  liveRaw: string, profiles: SavedProfile[], owner: string, named: string, nameOf: (s: string) => string,
): string {
  const livePlan = planOf(liveRaw);
  const ownerPlan = profiles.find((p) => p.slug === owner)?.subscriptionType ?? "";
  const namedPlan = profiles.find((p) => p.slug === named)?.subscriptionType ?? "";
  if (!livePlan || !ownerPlan || !namedPlan || ownerPlan === namedPlan) return "";
  if (livePlan === ownerPlan) return ` The current login's plan (${livePlan}) matches ${nameOf(owner)}'s saved login, not ${nameOf(named)}'s.`;
  if (livePlan === namedPlan) return ` The current login's plan (${livePlan}) matches ${nameOf(named)}'s saved login, not ${nameOf(owner)}'s.`;
  return "";
}
