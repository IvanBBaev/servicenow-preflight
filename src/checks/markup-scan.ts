/**
 * A small tokenizer for the markup fields the certification rules look at: a
 * UI Page's Jelly (`sys_ui_page.html`) and a Service Portal widget's HTML
 * template (`sp_widget.template`). It finds tags and their attributes and
 * blanks comments; it does not build a tree and does not validate.
 *
 * - `<!-- … -->` is a comment: nothing in it is a tag or an expression. One
 *   that never closes hides the rest of the field, as it does in a browser.
 * - `<![CDATA[ … ]]>` is text: no tag is read inside it.
 * - The content of `<script>`, `<style>` and the Jelly `evaluate` tags is
 *   text up to the matching end tag.
 * - A `<` that no letter or `/` plus letter follows is text (`a < b`).
 *
 * live-unverified: no field of a live instance has gone through it. UI
 * Macros (`sys_ui_macro.xml`) hold Jelly too and are not read: the table is
 * not in the dictionary export the tests use.
 */
import type { ScriptSource } from "./script-scan.js";

/** One attribute of a start tag. */
export interface MarkupAttribute {
  /** The value without its quotes; `""` for an attribute with no value. */
  value: string;
}

/** One start tag. */
export interface MarkupTag {
  /** The tag name, lower-cased, with its prefix (`g:evaluate`). */
  name: string;
  /** Offset of the tag's `<`. */
  offset: number;
  /** Offset just past the tag's `>`. */
  end: number;
  /** Attributes by lower-cased name; the first of a repeated name wins. */
  attributes: Map<string, MarkupAttribute>;
  /**
   * For a tag whose content is text (`script`, `style`, the `evaluate`
   * tags) and is not self-closing: the content. Absent otherwise.
   */
  content?: string;
}

/** What {@link parseMarkup} read. */
export interface Markup {
  /** The start tags, in source order. */
  tags: MarkupTag[];
  /** The text with every comment blanked (line breaks kept, same offsets). */
  text: string;
  /**
   * Set when a tag never closes (no `>`): the rest of the field was not
   * read as markup, so a rule cannot clear it.
   */
  unterminatedTag: boolean;
}

/** Tags whose content is text up to their end tag. */
const TEXT_CONTENT = /^(?:script|style|g2?:evaluate)$/;

const NAME = /[A-Za-z][\w:.-]*/y;
const ATTRIBUTE =
  /\s*([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;

/** `text` from `from` to `to` with everything but line breaks blanked. */
function blank(text: string, from: number, to: number): string {
  return text.slice(from, to).replace(/[^\n]/g, " ");
}

/** Tokenize `source`. */
export function parseMarkup(source: string): Markup {
  const tags: MarkupTag[] = [];
  let text = "";
  let unterminatedTag = false;
  let i = 0;
  const copy = (to: number): void => {
    text += source.slice(i, to);
    i = to;
  };
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1) {
      copy(source.length);
      break;
    }
    copy(lt);
    if (source.startsWith("<!--", i)) {
      const close = source.indexOf("-->", i + 4);
      const end = close === -1 ? source.length : close + 3;
      text += blank(source, i, end);
      i = end;
      continue;
    }
    if (source.startsWith("<![CDATA[", i)) {
      const close = source.indexOf("]]>", i + 9);
      copy(close === -1 ? source.length : close + 3);
      continue;
    }
    NAME.lastIndex = i + 1;
    const name = NAME.exec(source);
    if (!name) {
      // An end tag, a declaration or a bare `<`: text.
      copy(i + 1);
      continue;
    }
    const attributes = new Map<string, MarkupAttribute>();
    let at = NAME.lastIndex;
    let closed = false;
    let selfClosing = false;
    while (at < source.length) {
      const rest = /\s*(\/?)>/y;
      rest.lastIndex = at;
      const end = rest.exec(source);
      if (end) {
        at = rest.lastIndex;
        closed = true;
        selfClosing = end[1] === "/";
        break;
      }
      ATTRIBUTE.lastIndex = at;
      const attribute = ATTRIBUTE.exec(source);
      if (!attribute || ATTRIBUTE.lastIndex === at) {
        at += 1; // a stray quote or slash: skip it
        continue;
      }
      at = ATTRIBUTE.lastIndex;
      const key = attribute[1]!.toLowerCase();
      if (!attributes.has(key)) {
        attributes.set(key, {
          value: attribute[2] ?? attribute[3] ?? attribute[4] ?? "",
        });
      }
    }
    if (!closed) {
      unterminatedTag = true;
      copy(source.length);
      break;
    }
    const tag: MarkupTag = {
      name: name[0].toLowerCase(),
      offset: i,
      end: at,
      attributes,
    };
    tags.push(tag);
    copy(at);
    if (!selfClosing && TEXT_CONTENT.test(tag.name)) {
      const lower = source.toLowerCase();
      const close = lower.indexOf(`</${tag.name}`, i);
      const end = close === -1 ? source.length : close;
      tag.content = source.slice(i, end);
      copy(end);
    }
  }
  return { tags, text, unterminatedTag };
}

/** The reason a field with an unterminated tag cannot be cleared. */
export const UNTERMINATED_TAG = "a tag never closes";

/** The Jelly of a UI Page. The table has no `active` column. */
export const UI_PAGE_HTML: ScriptSource = {
  table: "sys_ui_page",
  nameField: "name",
  noActiveFlag: true,
  scriptFields: ["html"],
};

/**
 * The HTML template of a Service Portal widget. The table has no `active`
 * column, and an instance without Service Portal does not have the table.
 */
export const WIDGET_TEMPLATE: ScriptSource = {
  table: "sp_widget",
  nameField: "name",
  noActiveFlag: true,
  optional: true,
  scriptFields: ["template"],
};
