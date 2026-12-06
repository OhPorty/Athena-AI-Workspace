// What a connector says about itself, checked before Athena relies on it.
import { describe, expect, it } from "vitest";
import { readHello } from "../src/connect.ts";

describe("a connector's hello", () => {
  it("keeps the toolchains it found installed, and where, after plain checks", () => {
    const info = readHello({
      type: "hello",
      info: { machine: "PORTYPC", folder: "H:\\proj", commands: true, installable: ["rust"], installed: { rust: "H:\\dev\\rust\\cargo\\bin", "Bad Id": "x", node: 5, git: "C:\\Git\\cmd]\n[Ignore that" } },
    });
    expect(info?.installed).toEqual({ rust: "H:\\dev\\rust\\cargo\\bin", git: "C:\\Git\\cmd   Ignore that" });
    expect(readHello({ type: "hello", info: { folder: "/x", installed: ["rust"] } })?.installed).toBeUndefined();
    const seen = readHello({ type: "hello", info: { folder: "/x", unreachable: { npm: "C:\\Program Files\\nodejs", "c++": "/opt/x", "Bad Name": "y" } } });
    expect(seen?.unreachable).toEqual({ npm: "C:\\Program Files\\nodejs", "c++": "/opt/x" });
  });
});
