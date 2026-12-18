import { Hono } from "hono";
import type { BrowserStep } from "../BrowserStep";
import { issueStep } from "./handlers/browserstep";
import type { BrowserStepVariables } from "./handlers/browserstep";

/** `POST /cli/api/browser-step`: a link for one step of the Android app in a browser tab. */
export function browserStepApi(steps: BrowserStep): Hono<{ Variables: BrowserStepVariables }> {
  const hono = new Hono<{ Variables: BrowserStepVariables }>();

  hono.use("*", async (context, next) => {
    context.set("browserSteps", steps);
    await next();
  });
  hono.post("/", issueStep);

  return hono;
}
