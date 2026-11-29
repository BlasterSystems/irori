import { describe, expect, it } from "vitest";
import {
  deleteConfirmCopy,
  deleteRequestFor,
  filterModels,
  inventorySummary,
  leftoverLabel,
  orphanActionsFor,
  orphanHint,
  orphanRowsFor,
  orphanStoreNote,
  registerCopy,
  registerRequestFor,
  resumeCopy,
  resumeRequestFor,
  storeMountLabel,
  type DeleteTarget,
} from "../src/inventory";

const MODEL = { name: "glm-4", repository: "org/glm-4", runtime: "vllm", bytes: 2_000_000_000 };

describe("deleteRequestFor", () => {
  it("maps a store row to nas-delete-apply", () => {
    const target: DeleteTarget = { scope: "store", name: "glm-4", repository: "org/glm-4", bytes: 1 };
    expect(deleteRequestFor(target)).toEqual({ kind: "nas-delete-apply", params: { name: "glm-4" } });
  });

  it("maps a local row to delete-local as the cache owner", () => {
    const target: DeleteTarget = { scope: "local", name: "glm-4", repository: "org/glm-4", bytes: null, user: "operator", cacheDir: "/home/operator/.cache/huggingface/hub" };
    expect(deleteRequestFor(target)).toEqual({ kind: "delete-local", params: { name: "glm-4", user: "operator" } });
  });

  it("maps a leftover to gc-objects with its three-part path", () => {
    const target: DeleteTarget = { scope: "leftover", name: "old", object: "/mnt/llms/models/org/repo/abc--def", target: "org/repo/abc--def", bytes: 1, error: null };
    expect(deleteRequestFor(target)).toEqual({ kind: "gc-objects", params: { targets: ["org/repo/abc--def"], apply: true } });
  });

  it("refuses a leftover without a derivable target", () => {
    const target: DeleteTarget = { scope: "leftover", name: null, object: "/weird/path", target: "", bytes: null, error: null };
    expect(deleteRequestFor(target)).toBeNull();
  });
});

describe("deleteConfirmCopy", () => {
  it("names the node-local cache and the store in the copy", () => {
    expect(
      deleteConfirmCopy({ scope: "local", name: "glm", repository: "o/r", bytes: null, user: "root", cacheDir: "/root/.cache/huggingface/hub" }),
    ).toMatchObject({ title: "Delete glm from root's cache?", danger: "Delete local copy" });
    expect(deleteConfirmCopy({ scope: "store", name: "glm", repository: "o/r", bytes: null })).toMatchObject({
      title: "Delete glm from the store?",
      danger: "Delete from store",
    });
    expect(deleteConfirmCopy({ scope: "leftover", name: null, object: "/x", target: "o/r/a--b", bytes: null, error: null }).danger).toBe("Remove leftover");
  });
});

describe("orphanRowsFor (IR-133)", () => {
  it("joins states onto orphans and defaults missing ones to unknown", () => {
    expect(
      orphanRowsFor({
        orphans: ["a/one", "b/two", "c/three"],
        orphanStates: [
          { repo: "b/two", state: "resumable" },
          { repo: "a/one", state: "adoptable" },
        ],
      }),
    ).toEqual([
      { repo: "a/one", state: "adoptable", storeNames: null },
      { repo: "b/two", state: "resumable", storeNames: null },
      { repo: "c/three", state: "unknown", storeNames: null },
    ]);
  });

  it("keeps pre-classification reports rendering as unknown (Register-only)", () => {
    expect(orphanRowsFor({ orphans: ["x/y"], orphanStates: [] })).toEqual([{ repo: "x/y", state: "unknown", storeNames: null }]);
    expect(orphanHint("unknown")).toBeNull();
    expect(orphanHint("resumable")).toContain("completed files are not re-copied");
  });
});

describe("orphan store names (IRI-183)", () => {
  const model = (name: string, repository: string) => ({ name, repository, runtime: "vllm", bytes: null });
  const store = {
    models: [
      model("glm-5.3-flash-dflash2", "incoai/GLM-5.3-Flash-DFlash2"),
      model("Muse-Glimmer-30B-GGUF-kquant", "meta-models/Muse-Glimmer-30B-GGUF"),
      model("Muse-Glimmer-30B-GGUF-draft", "meta-models/Muse-Glimmer-30B-GGUF"),
    ],
  };
  const rows = (orphans: string[], state: "adoptable" | "resumable" = "adoptable") =>
    orphanRowsFor({ orphans, orphanStates: orphans.map((repo) => ({ repo, state })) }, store);

  it("dispatches the store name when one store model has the repository", () => {
    // The cache dir name gives the id in the publisher's case; the store may differ.
    const [row] = rows(["incoai/glm-5.3-flash-dflash2"]);
    expect(row!.storeNames).toEqual(["glm-5.3-flash-dflash2"]);
    expect(orphanActionsFor(row!)).toEqual([{ target: "glm-5.3-flash-dflash2", label: "Register" }]);
    expect(orphanStoreNote(row!)).toBe("store model glm-5.3-flash-dflash2");
    expect(registerRequestFor(orphanActionsFor(row!)[0]!.target, "operator")).toEqual({
      kind: "register-local",
      params: { name: "glm-5.3-flash-dflash2", user: "operator" },
    });
  });

  it("resumes by store name too", () => {
    const [row] = rows(["incoai/GLM-5.3-Flash-DFlash2"], "resumable");
    const actions = orphanActionsFor(row!);
    expect(actions).toEqual([{ target: "glm-5.3-flash-dflash2", label: "Resume transfer" }]);
    expect(resumeRequestFor(actions[0]!.target, "operator")).toEqual({
      kind: "sync-local",
      params: { name: "glm-5.3-flash-dflash2", user: "operator" },
    });
  });

  it("offers one action per store name when several share the repository", () => {
    const [row] = rows(["meta-models/Muse-Glimmer-30B-GGUF"]);
    expect(orphanActionsFor(row!)).toEqual([
      { target: "Muse-Glimmer-30B-GGUF-draft", label: "Register as Muse-Glimmer-30B-GGUF-draft" },
      { target: "Muse-Glimmer-30B-GGUF-kquant", label: "Register as Muse-Glimmer-30B-GGUF-kquant" },
    ]);
    expect(orphanStoreNote(row!)).toContain("2 store models");
    const [resumable] = rows(["meta-models/Muse-Glimmer-30B-GGUF"], "resumable");
    expect(orphanActionsFor(resumable!).map((a) => a.label)).toEqual([
      "Resume as Muse-Glimmer-30B-GGUF-draft",
      "Resume as Muse-Glimmer-30B-GGUF-kquant",
    ]);
  });

  it("offers nothing when the repository is not in a known store view", () => {
    const [row] = rows(["someone/hand-downloaded"]);
    expect(row!.storeNames).toEqual([]);
    expect(orphanActionsFor(row!)).toEqual([]);
    expect(orphanStoreNote(row!)).toContain("not found in this node's view of the store");
  });

  it("keeps sending the repository id when the store view is unknown", () => {
    // No store on the node, a caller without one, and a view that lists nothing.
    const cache = { orphans: ["incoai/GLM-5.3-Flash-DFlash2"], orphanStates: [] };
    for (const row of [orphanRowsFor(cache, null)[0], orphanRowsFor(cache)[0], orphanRowsFor(cache, { models: [] })[0]]) {
      expect(row!.storeNames).toBeNull();
      expect(orphanActionsFor(row!)).toEqual([{ target: "incoai/GLM-5.3-Flash-DFlash2", label: "Register" }]);
      expect(orphanStoreNote(row!)).toBeNull();
    }
  });

  it("names the store model in the confirm title only when it differs from the repository", () => {
    expect(registerCopy("o/r", "r-q4").title).toBe("Register o/r from the local cache as r-q4?");
    expect(registerCopy("o/r", "o/r").title).toBe("Register o/r from the local cache?");
    expect(resumeCopy("o/r", "r-q4").title).toBe("Resume transferring o/r as r-q4?");
    expect(resumeCopy("o/r").title).toBe("Resume transferring o/r?");
  });
});

describe("resumeRequestFor (IR-133)", () => {
  it("maps a resumable orphan to a per-user sync-local job", () => {
    expect(resumeRequestFor("Mia-AiLab/GLM-5.3-EXL3-2.75bpw-TensorFold", "operator")).toEqual({
      kind: "sync-local",
      params: { name: "Mia-AiLab/GLM-5.3-EXL3-2.75bpw-TensorFold", user: "operator" },
    });
  });

  it("states the transfer continues from staging", () => {
    const copy = resumeCopy("o/r");
    expect(copy.danger).toBe("Resume transfer");
    expect(copy.body).toContain("not re-transferred");
  });
});

describe("registerRequestFor (IR-104)", () => {
  it("maps an orphan to a per-user register-local job", () => {
    expect(registerRequestFor("Mia-AiLab/GLM-5.3-Flash-EXL3-4bpw-TensorFold-Ablit", "operator")).toEqual({
      kind: "register-local",
      params: { name: "Mia-AiLab/GLM-5.3-Flash-EXL3-4bpw-TensorFold-Ablit", user: "operator" },
    });
  });

  it("states that nothing is transferred", () => {
    const copy = registerCopy("o/r");
    expect(copy.danger).toBe("Register");
    expect(copy.body).toContain("Nothing is transferred");
    expect(copy.body).toContain("refuses");
  });
});

describe("storeMountLabel", () => {
  const storage = [
    { mount: "/", fs: "ext4" },
    { mount: "/mnt/nas", fs: "cifs" },
  ];

  it("picks the longest mount prefix and its filesystem", () => {
    expect(storeMountLabel("/mnt/nas", storage)).toBe("/mnt/nas · cifs");
    expect(storeMountLabel("/mnt/nas/models", storage)).toBe("/mnt/nas · cifs");
  });

  it("falls back to the raw root when no mount matches", () => {
    expect(storeMountLabel("/srv/llms", storage)).toBe("/srv/llms");
    expect(storeMountLabel("/mnt/nas", null)).toBe("/mnt/nas");
  });
});

describe("model list helpers", () => {
  it("filters by name or repository, case-insensitively", () => {
    const rows = [MODEL, { name: "qwen", repository: "Qwen/Qwen3", runtime: "vllm", bytes: null }];
    expect(filterModels(rows, "GLM").map((m) => m.name)).toEqual(["glm-4"]);
    expect(filterModels(rows, "qwen/q").map((m) => m.name)).toEqual(["qwen"]);
    expect(filterModels(rows, "  ")).toHaveLength(2);
  });

  it("summarizes counts and known bytes only", () => {
    expect(inventorySummary([MODEL, { ...MODEL, name: "b", bytes: null }])).toBe("2 models · 2 GB");
    expect(inventorySummary([])).toBe("0 models");
  });

  it("labels a leftover by name, then by object basename", () => {
    expect(leftoverLabel({ name: "old", object: "/x/y", target: null, error: null, failedAt: null, bytes: null })).toBe("old");
    expect(leftoverLabel({ name: null, object: "/x/y/abc--def", target: null, error: null, failedAt: null, bytes: null })).toBe("abc--def");
  });
});
