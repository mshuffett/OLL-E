import { describe, expect, it } from "bun:test";
import { classifyFailure } from "../src/extensions/failure.ts";

describe("classifyFailure — transient", () => {
  it("reads a socket code off the cause chain", () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
      code: "ECONNREFUSED",
    });
    const err = new Error("telegram getMe failed", { cause });
    const c = classifyFailure(err);
    expect(c.classification).toBe("transient");
    expect(c.reason).toBe("code:ECONNREFUSED");
    expect(c.message).toBe("telegram getMe failed");
  });

  it("classifies a flattened message with no cause — the wild-extension case", () => {
    // Agent-authored smokes routinely rethrow a string and drop the cause;
    // the message regexes have to carry that case standalone.
    const c = classifyFailure(new Error("freshrss login — Unable to connect"));
    expect(c.classification).toBe("transient");
    expect(c.reason).toBe("message:unable-to-connect");
  });

  it("classifies a flattened error code appearing only as text", () => {
    const c = classifyFailure(new Error("probe failed: ENOTFOUND api.telegram.org"));
    expect(c.classification).toBe("transient");
    expect(c.reason).toBe("message:code");
  });

  it("classifies upstream 429 and 503 as transient", () => {
    expect(classifyFailure(new Error("HTTP 429 from api")).classification).toBe("transient");
    expect(classifyFailure(new Error("HTTP 503 Service Unavailable")).classification).toBe(
      "transient",
    );
  });

  it("classifies AbortError and timeouts as transient", () => {
    const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    expect(classifyFailure(abort).reason).toBe("name:AbortError");
    const timeout = classifyFailure(
      new Error(`extensions: smoke test for "slow" timed out after 30000ms`),
    );
    expect(timeout.classification).toBe("transient");
    expect(timeout.reason).toBe("message:timeout");
  });

  it("defaults unknown failures to transient", () => {
    // A false permanent silently drops a capability forever; a false
    // transient costs a few bounded retries and escalates anyway.
    const c = classifyFailure(new Error("wat"));
    expect(c.classification).toBe("transient");
    expect(c.reason).toBe("default:unknown");
  });

  it("survives non-Error throws", () => {
    const c = classifyFailure("plain string blew up");
    expect(c.classification).toBe("transient");
    expect(c.message).toBe("plain string blew up");
  });
});

describe("classifyFailure — permanent", () => {
  it("classifies rejected credentials", () => {
    const c = classifyFailure(new Error("getMe: 401 Unauthorized"));
    expect(c.classification).toBe("permanent");
    expect(c.reason).toBe("message:http-auth");
    expect(classifyFailure(new Error("invalid api key")).classification).toBe("permanent");
    expect(classifyFailure(new Error("request forbidden by upstream")).classification).toBe(
      "permanent",
    );
  });

  it("classifies broken code by error name", () => {
    const syntax = Object.assign(new Error("Unexpected token"), { name: "SyntaxError" });
    expect(classifyFailure(syntax)).toMatchObject({
      classification: "permanent",
      reason: "name:SyntaxError",
    });
    const ref = Object.assign(new Error("x is not defined"), { name: "ReferenceError" });
    expect(classifyFailure(ref).classification).toBe("permanent");
  });

  it("classifies structural extension errors", () => {
    expect(
      classifyFailure(new Error(`extensions: manifest name "x" != dir "y"`)).classification,
    ).toBe("permanent");
    expect(classifyFailure(new Error("extensions: module has no register()")).classification).toBe(
      "permanent",
    );
    expect(classifyFailure(new Error("manifest[root]: version required")).classification).toBe(
      "permanent",
    );
  });

  it("prefers permanent evidence anywhere in the chain over transient prose", () => {
    // The network came back and revealed the real problem: bad credentials
    // behind what read like a connectivity failure.
    const cause = new Error("401 Unauthorized");
    const c = classifyFailure(new Error("fetch failed", { cause }));
    expect(c.classification).toBe("permanent");
  });
});
