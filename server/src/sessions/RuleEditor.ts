import type { Identity } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import { auditLine } from "./editaudit";
import { nudge as realNudge, nudgeMessage } from "./nudge";
import type { NudgeResult } from "./nudge";
import { parseRuleEdit } from "./requests";
import type { RuleEdit } from "./requests";
import { SettingsError } from "./SettingsFile";
import type { Layer, LayerScope, SettingsFile } from "./SettingsFile";

/** The session to tell after an add, and the user to tell it as. */
export interface NudgeTarget {
  home: string;
  identity?: Identity;
  sessionId: string;
}

/** One request to add or remove a rule. The caller of the editor finds the settings file and the nudge target. */
export interface RuleEditRequest {
  action: "add" | "remove";
  /** The scopes that the route accepts. */
  scopes: readonly LayerScope[];
  allowNudge: boolean;
  /** The request body, as it came. */
  body: unknown;
  /** The login of the caller, and the instance id from the route. Both go to the audit line. */
  caller: string;
  instance: string;
  /** The file of a scope, or undefined when there is none. */
  settingsFile(scope: LayerScope): Promise<SettingsFile | undefined>;
  nudgeTarget(): Promise<NudgeTarget>;
}

/** The status and the JSON body of the answer: the updated layer (with the nudge result), or `{ error }`. */
export interface RuleEditResult {
  status: number;
  body: object;
}

export interface RuleEditorDeps {
  /** Where the audit lines go. */
  log: (line: string) => void;
  nudge?: typeof realNudge;
}

/** The file of a scope, or the refusal that says why there is none. */
async function fileFor(request: RuleEditRequest, scope: LayerScope): Promise<SettingsFile> {
  const file = await request.settingsFile(scope);
  if (file) return file;
  if (scope === "managed" || scope === "legacy-local")
    throw new HttpError(403, `the ${scope} settings file is read-only`);
  throw new HttpError(404, "settings file not found");
}

/**
 * Runs the edits of permission rules: checks the body, writes the file, and tells the live session when asked. It writes
 * one audit line for each edit. A SettingsError or HttpError becomes its status with `{ error }`. Any other error is
 * logged with status 500 and thrown again.
 */
export class RuleEditor {
  constructor(private readonly deps: RuleEditorDeps) {}

  /**
   * Runs one edit and writes its audit line. The line is written once the body is read, also when the edit fails.
   */
  async run(request: RuleEditRequest): Promise<RuleEditResult> {
    let status = 500;
    let nudgeValue = "off";

    try {
      const edit = parseRuleEdit(request.body, request.scopes, {
        allowNudge: request.allowNudge,
        remove: request.action === "remove",
      });
      const layer = await this.write(request, edit);
      status = 200;
      if (request.action !== "add" || !edit.nudge) return { status, body: layer };
      const result = await this.sendNudge(request, edit, layer.path);
      nudgeValue = result.sent ? "sent" : result.reason;
      return { status, body: { ...layer, nudge: result } };
    } catch (error) {
      if (error instanceof SettingsError || error instanceof HttpError) {
        status = error.status;
        return { status, body: { error: error.message } };
      }

      throw error;
    } finally {
      this.deps.log(
        auditLine({
          caller: request.caller,
          instance: request.instance,
          body: request.body,
          action: request.action,
          status,
          nudge: nudgeValue,
        }),
      );
    }
  }

  private async write(request: RuleEditRequest, edit: RuleEdit): Promise<Layer> {
    const file = await fileFor(request, edit.scope);

    if (request.action === "add")
      return file.addRule({ list: edit.list, raw: edit.rule, expectedHash: edit.expectedHash });
    return file.removeRule({ list: edit.list, raw: edit.rule, expectedHash: edit.expectedHash ?? "" });
  }

  /** Sends the nudge after a successful add. Any failure, a throw included, is send_failed and never changes the add. */
  private async sendNudge(request: RuleEditRequest, edit: RuleEdit, path: string | null): Promise<NudgeResult> {
    try {
      if (path === null) return { sent: false, reason: "send_failed" };
      const target = await request.nudgeTarget();
      return await (this.deps.nudge ?? realNudge)({
        home: target.home,
        sessionId: target.sessionId,
        message: nudgeMessage({ list: edit.list, path }),
        ...(target.identity ? { identity: target.identity } : {}),
      });
    } catch {
      return { sent: false, reason: "send_failed" };
    }
  }
}
