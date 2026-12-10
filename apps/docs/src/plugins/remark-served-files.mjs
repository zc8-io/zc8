// ```yaml file=kubernetes/postgres/pg-cluster.yaml``` -> the block shows public/files/<path> as it is served at
// /docs/files/<path> (D69): one source for the page and the file people apply, so they can't drift.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

export default function remarkServedFiles({ base = "/docs", root = "public/files" } = {}) {
  return (tree, file) => {
    const walk = (node) => {
      if (!node.children) return;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        const m = child.type === "code" && /(?:^|\s)file=(\S+)/.exec(child.meta ?? "");
        if (m) {
          const rel = m[1];
          let text;
          try {
            text = readFileSync(join(root, rel), "utf8");
          } catch {
            file.fail(`served file not found: ${root}/${rel}`, child);
          }
          child.value = text.replace(/\n$/, "");
          child.meta = `title="${basename(rel)}"`;
          const url = `${base}/files/${rel}`;
          node.children.splice(i + 1, 0, {
            type: "paragraph",
            children: [
              { type: "text", value: "Served file: " },
              { type: "link", url, children: [{ type: "inlineCode", value: `$DOCS/files/${rel}` }] },
            ],
          });
          i++;
        } else walk(child);
      }
    };
    walk(tree);
  };
}
