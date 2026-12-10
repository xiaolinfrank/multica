import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  findLocalPathsInText,
  localPathFromDestination,
  localPathFromText,
  localPathHref,
} from "@multica/ui/markdown/local-paths";

const LOCAL_PATH_ATTR = "data-editor-local-path";

export function editorLocalPath(anchor: Element | null): string | null {
  return anchor?.getAttribute(LOCAL_PATH_ATTR) ??
    anchor?.querySelector(`[${LOCAL_PATH_ATTR}]`)?.getAttribute(LOCAL_PATH_ATTR) ?? null;
}

function decoratePaths(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
    if (!node.isText || !node.text) return true;

    const link = node.marks.find((mark) => mark.type.name === "link");
    const inlineCode = node.marks.some((mark) => mark.type.spec.code);
    const addPath = (start: number, end: number, path: string) => {
      decorations.push(Decoration.inline(pos + start, pos + end, {
        nodeName: link ? "span" : "a",
        ...(link ? {} : { href: localPathHref(path) }),
        [LOCAL_PATH_ATTR]: path,
        dir: "ltr",
        class: "cursor-pointer underline decoration-dotted underline-offset-2 hover:decoration-solid",
      }));
    };

    if (link || inlineCode) {
      const href: unknown = link?.attrs.href;
      const path = link
        ? typeof href === "string" && localPathFromDestination(href)
        : localPathFromText(node.text);
      if (path) addPath(0, node.text.length, path);
      return false;
    }

    for (const { start, end, path } of findLocalPathsInText(node.text)) {
      addPath(start, end, path);
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/** Decorations keep the path controls out of saved Markdown and the Yjs doc. */
export const LocalPathLinksExtension = Extension.create({
  name: "localPathLinks",
  addProseMirrorPlugins() {
    const plugin: Plugin<DecorationSet> = new Plugin({
      state: {
        init: (_config, state) => decoratePaths(state.doc),
        apply: (tr, paths) => tr.docChanged ? decoratePaths(tr.doc) : paths,
      },
      props: { decorations: (state) => plugin.getState(state) },
    });
    return [plugin];
  },
});
