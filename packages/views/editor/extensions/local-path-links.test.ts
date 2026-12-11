import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { createEditorExtensions } from ".";
import { preprocessMarkdown } from "../utils/preprocess";
import { editorLocalPath } from "./local-path-links";

let editor: Editor | undefined;
afterEach(() => editor?.destroy());

describe("local paths in issue description editors", () => {
  it("decorates prose, links and inline code without changing the document", () => {
    const markdown = [
      "在 /Users/example/报告.pdf。",
      "NAS 路径：'/Volumes/shared/projects/06管理与规划/12 月平台验收目标'",
      "`/Volumes/Team Files/共享目录`",
      "[报告](file:///Users/example/Team%20Files/报告.pdf)",
      "[附件](/Users/example/Team Files/附件 (最终版).pdf)",
      "[任务](/team/issues/MUL-1)",
      "```\n/Users/example/script.sh\n```",
    ].join("\n\n");
    // The Markdown codec escapes brackets in malformed links treated as prose.
    const serialized = markdown.replace("[附件]", "\\[附件\\]");
    editor = new Editor({
      element: document.createElement("div"),
      extensions: createEditorExtensions({ disableMentions: true, enableLocalPathLinks: true }),
      content: preprocessMarkdown(markdown, { cdnDomain: "" }),
      contentType: "markdown",
    });

    const links = [...editor.view.dom.querySelectorAll("a")];
    expect(links.map(editorLocalPath)).toEqual([
      "/Users/example/报告.pdf",
      "/Volumes/shared/projects/06管理与规划/12 月平台验收目标",
      "/Volumes/Team Files/共享目录",
      "/Users/example/Team Files/报告.pdf",
      "/Users/example/Team Files/附件 (最终版).pdf",
      null,
    ]);
    expect(editor.getMarkdown()).toBe(serialized);

    editor.commands.insertContentAt(1, "更新：");
    expect(editor.getMarkdown().trimEnd()).toBe(`更新：${serialized}`);
    expect(editor.view.dom.querySelectorAll("a")).toHaveLength(links.length);
  });
});
