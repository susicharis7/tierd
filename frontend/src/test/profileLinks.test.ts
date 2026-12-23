import { describe, expect, it } from "vitest";
import { toGithubLink, toWebsiteLink } from "../features/profileFeatures/profileLinks";

describe("toGithubLink", () => {
  it("links a handle to github.com", () => {
    expect(toGithubLink("@octo-cat")).toEqual({
      href: "https://github.com/octo-cat",
      label: "github.com/octo-cat",
    });
  });
  it.each([null, "", "a/b", "evil.com", "a b"])("rejects %s", (v) => {
    expect(toGithubLink(v)).toBeNull();
  });
});

describe("toWebsiteLink", () => {
  it("accepts full URLs and bare domains", () => {
    expect(toWebsiteLink("https://www.example.com/")?.label).toBe("example.com");
    expect(toWebsiteLink("example.com/me")?.href).toBe("https://example.com/me");
  });
  it.each([null, " ", "javascript:alert(1)", "data:text/html,x", "http://"])("rejects %s", (v) => {
    expect(toWebsiteLink(v)).toBeNull();
  });
});
