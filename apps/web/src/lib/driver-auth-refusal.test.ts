import { describe, expect, it } from "vitest";
import { driverAuthRefusal } from "./driver-auth-refusal";

describe("driverAuthRefusal", () => {
  it("points a taken name on New profile at Sign in, not only at another name", () => {
    const message = driverAuthRefusal("register", "name_taken");
    expect(message).toMatch(/already registered/);
    expect(message).toMatch(/use Sign in/);
    expect(message).toMatch(/pick a different name/);
  });

  it("points a taken guest name at Sign in before suggesting another", () => {
    expect(driverAuthRefusal("guest", "name_taken", "Mike 2")).toMatch(/use Sign in; otherwise try “Mike 2”/);
    expect(driverAuthRefusal("guest", "name_taken")).toMatch(/use Sign in; otherwise pick a different name/);
  });

  it("points a wrong PIN at staff and a new driver at New profile", () => {
    const message = driverAuthRefusal("login", "invalid_credentials");
    expect(message).toMatch(/ask staff to reset your PIN/);
    expect(message).toMatch(/New profile/);
  });

  it("says a locked name is locked", () => {
    expect(driverAuthRefusal("login", "locked")).toMatch(/Too many wrong PINs/);
  });

  it.each(["guest", "login", "register"] as const)("asks for a minute's wait when %s is rate limited", (mode) => {
    const message = driverAuthRefusal(mode, "rate_limited");
    expect(message).toMatch(/wait a minute/);
    expect(message).not.toMatch(/PIN|Something went wrong/);
  });

  it("falls back to a retry for anything else", () => {
    expect(driverAuthRefusal("login", "server_error")).toMatch(/try again/);
  });
});
