// The markup tokenizer and what each markup rule reports. A case is a field
// text, the lines it must report in order, and whether the field is left
// unverified.
import { test } from "node:test";
import assert from "node:assert/strict";

import { missingIntegrity } from "../../build/checks/external-sri.js";
import { unescapedExpressions } from "../../build/checks/jelly-escaping.js";
import { interpolatedEvaluates } from "../../build/checks/jelly-evaluate.js";
import {
  UI_PAGE_HTML,
  WIDGET_TEMPLATE,
  parseMarkup,
} from "../../build/checks/markup-scan.js";
import { unprotectedBlankTargets } from "../../build/checks/tabnabbing.js";

function cases(title, rule, id, list) {
  for (const [what, text, want, unverified = false] of list) {
    test(`${title}: ${what}`, () => {
      const result = rule(text);
      assert.deepEqual(
        (result.hits ?? []).map((hit) => hit.line),
        want,
      );
      for (const hit of result.hits ?? []) assert.equal(hit.patternId, id);
      assert.equal(result.unverified !== undefined, unverified);
    });
  }
}

test("parseMarkup reads tags and attributes, lower-cased, first value wins", () => {
  const { tags, unterminatedTag } = parseMarkup(
    `<A HREF="x" Target='_blank' rel=noopener disabled href="second">t</A><br/>`,
  );
  assert.equal(unterminatedTag, false);
  assert.deepEqual(
    tags.map((t) => t.name),
    ["a", "br"],
  );
  assert.deepEqual(
    [...tags[0].attributes].map(([k, v]) => [k, v.value]),
    [
      ["href", "x"],
      ["target", "_blank"],
      ["rel", "noopener"],
      ["disabled", ""],
    ],
  );
  assert.equal(tags[0].offset, 0);
  assert.equal(tags[0].content, undefined);
});

test("parseMarkup blanks comments and keeps offsets and line breaks", () => {
  const source = "a<!-- <b>\n$[x] -->c<i>";
  const { tags, text } = parseMarkup(source);
  assert.equal(text.length, source.length);
  assert.equal(text, "a        \n        c<i>");
  assert.deepEqual(
    tags.map((t) => t.name),
    ["i"],
  );
  // A comment that never closes hides the rest.
  assert.deepEqual(parseMarkup("x<!-- <a>").tags, []);
});

test("parseMarkup reads no tag in CDATA or in script, style and evaluate content", () => {
  const { tags } = parseMarkup(
    "<![CDATA[ <a> ]]><script>if (a<b) x='<a>';</script><STYLE><a></STYLE>" +
      "<g:evaluate>var a = '<a>';</g:evaluate><g2:evaluate expression='1'/><p>",
  );
  assert.deepEqual(
    tags.map((t) => [t.name, t.content]),
    [
      ["script", "if (a<b) x='<a>';"],
      ["style", "<a>"],
      ["g:evaluate", "var a = '<a>';"],
      ["g2:evaluate", undefined],
      ["p", undefined],
    ],
  );
  // Content with no end tag runs to the end of the field.
  assert.equal(parseMarkup("<script>var a;").tags[0].content, "var a;");
});

test("parseMarkup treats a bare < as text and flags a tag that never closes", () => {
  const plain = parseMarkup("a < b <1> </div> {{ a < b }}");
  assert.deepEqual(plain.tags, []);
  assert.equal(plain.unterminatedTag, false);
  const open = parseMarkup('<p>ok</p><span title="x');
  assert.deepEqual(
    open.tags.map((t) => t.name),
    ["p"],
  );
  assert.equal(open.unterminatedTag, true);
  // A `>` inside a quoted value does not end the tag.
  assert.equal(
    parseMarkup('<a title="a > b" target="_blank">').tags[0].attributes.get(
      "target",
    ).value,
    "_blank",
  );
});

test("the markup sources name the dictionary columns", () => {
  assert.deepEqual(UI_PAGE_HTML, {
    table: "sys_ui_page",
    nameField: "name",
    noActiveFlag: true,
    scriptFields: ["html"],
  });
  assert.deepEqual(WIDGET_TEMPLATE, {
    table: "sp_widget",
    nameField: "name",
    noActiveFlag: true,
    optional: true,
    scriptFields: ["template"],
  });
});

cases("jelly-escaping", unescapedExpressions, "unescaped-expression", [
  [
    "phase two in text, not phase one",
    "<div>$[jvar_x]</div>\n<p>${jvar_y}</p>",
    [1],
  ],
  [
    "named escaping and entity shortcuts",
    "<div>$[HTML:jvar_x] $[JS,HTML:a] $[ JS : b ] $[SP]$[AMP]$[AND]$[LT]$[GT]</div>",
    [],
  ],
  [
    "an HTML attribute is output, a Jelly attribute is logic",
    '<j2:if test="$[jvar_x == 1]">\n <a href="x?id=$[jvar_id]">$[jvar_t]</a>\n</j2:if>',
    [2, 2],
  ],
  [
    "comments are skipped; script content and CDATA are output",
    "<!-- $[a] -->\n<script>var x = '$[jvar_x]';</script>\n<![CDATA[ $[b] ]]>",
    [2, 3],
  ],
  [
    "attributes of Glide tags",
    '<g:evaluate var="jvar_a" expression="$[x]" />\n<g2:ui_button value="$[y]"/>',
    [],
  ],
  ["a tag that never closes", '<div>$[a]\n<span title="x', [1], true],
  ["a bare < is text", "a < b $[c] <1> </div>", [1]],
  ["another prefix is not an escaping", "$[NS:a] $[HTMLX:b] $[SPX]", [1, 1, 1]],
  ["an expression split over lines is not seen", "$[a\n]", []],
]);

cases("jelly-evaluate", interpolatedEvaluates, "interpolated-evaluate", [
  [
    "a phase-one expression in the script",
    "<g:evaluate var=\"jvar_n\">\n var gr = new GlideRecord('${jvar_table}');\n</g:evaluate>",
    [1],
  ],
  [
    "a constant script and the jelly object",
    '<g:evaluate jelly="true">\n var t = jelly.jvar_table;\n</g:evaluate>\n<g2:evaluate var="x" expression="gs.getUser()" />',
    [],
  ],
  [
    "the expression attribute, phase two, any case, not other tags",
    '\n<g2:evaluate expression="foo($[jvar_a])" />\n<G:EVALUATE>x = $[b];</G:EVALUATE>\n<div>${c}</div>',
    [2, 3],
  ],
  ["a comment", "<!-- <g:evaluate>${a}</g:evaluate> -->", []],
  [
    "a tag that never closes",
    "<g:evaluate>${a}</g:evaluate><g:evaluate var=",
    [1],
    true,
  ],
]);

cases("external-sri", missingIntegrity, "missing-integrity", [
  [
    "an external script, with and without integrity, and a local one",
    '<script src="https://cdn.example.com/a.js"></script>\n<script src="//cdn.example.com/b.js" integrity="sha384-abc"></script>\n<script src="/scripts/c.js"></script>\n<script>var a = \'<script src="https://x">\';</script>',
    [1],
  ],
  [
    "stylesheets only, any case, an empty integrity is none",
    '<link rel="stylesheet" href=\'HTTP://cdn.example.com/a.css\'>\n<link rel="icon" href="https://x/y.ico">\n<link href=//cdn/b.css rel="alternate stylesheet" integrity="">\n<link rel=stylesheet href="local.css"/>',
    [1, 3],
  ],
  [
    "a URL built by an expression is not judged",
    '<script src="${jvar_url}"></script><script src="{{c.url}}"></script>',
    [],
  ],
  ["a tag that never closes", '<script src="https://x/a.js"', [], true],
]);

cases("tabnabbing", unprotectedBlankTargets, "blank-target-without-noopener", [
  [
    "a blank target with and without a protecting rel",
    '<a href="https://x" target="_blank">x</a>\n<a target="_blank" rel="noopener noreferrer nofollow">y</a>\n<a target="_self">z</a>\n<a target=\' _BLANK \' rel=\'nofollow\'>q</a>\n<a target=_blank rel=noreferrer>r</a>',
    [1, 4],
  ],
  [
    "forms and areas, not other tags, comments or expressions",
    '<form target="_blank" action="x">\n<area target="_blank" rel="NoOpener">\n<div target="_blank"></div>\n<!-- <a target="_blank"> -->\n<a ng-attr-target="{{t}}" target="{{t}}">',
    [1],
  ],
  [
    "a longer token is not noopener",
    '<a target="_blank" rel="noopenerx">',
    [1],
  ],
]);
