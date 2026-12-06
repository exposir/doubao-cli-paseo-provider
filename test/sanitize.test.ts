import assert from "node:assert/strict";
import { StringDecoder } from "node:string_decoder";
import { test } from "node:test";
import { AssistantTextSanitizer, sanitizeAssistantText } from "../server/sanitize.js";

const SAMPLE_TAG = `<interaction_ask>{"questions":[{"display_message":"要我清理哪些？","options":[{"label":"清掉 10.9GB 安全缓存","description":"按上表清理缓存和旧日志"},{"label":"先不清，只要报告","description":"保留现状"}]}]}</interaction_ask>`;

const EXPECTED_RENDER = [
  "**要我清理哪些？**",
  "",
  "- **清掉 10.9GB 安全缓存** — 按上表清理缓存和旧日志",
  "- **先不清，只要报告** — 保留现状",
].join("\n");

test("sanitizeAssistantText formats leaked interaction_ask tags into readable markdown", () => {
  const raw = `分析完成。\n\n${SAMPLE_TAG}`;
  assert.equal(sanitizeAssistantText(raw), `分析完成。\n\n${EXPECTED_RENDER}`);
});

test("AssistantTextSanitizer keeps emitted output strictly monotonic when streaming char-by-char", () => {
  const raw = `扫描完成，结果如下。${SAMPLE_TAG}\n如需调整请告诉我。`;
  const sanitizer = new AssistantTextSanitizer();
  let accumulated = "";
  for (const ch of raw) {
    const piece = sanitizer.push(ch);
    const next = accumulated + piece;
    assert.ok(next.startsWith(accumulated));
    accumulated = next;
  }
  accumulated += sanitizer.finish();
  assert.equal(accumulated, `扫描完成，结果如下。\n\n${EXPECTED_RENDER}\n如需调整请告诉我。`);
  assert.ok(!accumulated.includes("<interaction_ask>"));
});

test("AssistantTextSanitizer preserves code fences, inline code, invalid JSON, and unclosed tags", () => {
  const fenced = "示例：\n```xml\n" + SAMPLE_TAG + "\n```\n结束";
  assert.equal(sanitizeAssistantText(fenced), fenced);

  const inlineCode = "标签名是 `<interaction_ask>{\"questions\":[{\"title\":\"x\",\"options\":[\"a\"]}]}</interaction_ask>`。";
  assert.equal(sanitizeAssistantText(inlineCode), inlineCode);

  const malformed = "正文\n<interaction_ask>{not json}</interaction_ask>\n后续";
  assert.equal(sanitizeAssistantText(malformed), malformed);

  const wrongSchema = "正文\n<interaction_ask>{\"foo\":1}</interaction_ask>";
  assert.equal(sanitizeAssistantText(wrongSchema), wrongSchema);

  const unclosed = "正文\n<interaction_ask>{\"questions\":[";
  assert.equal(sanitizeAssistantText(unclosed), unclosed);

  const normalAngle = "满足 a < b 且 <div>ok</div>";
  assert.equal(sanitizeAssistantText(normalAngle), normalAngle);
});

test("AssistantTextSanitizer supports multiple questions and string options", () => {
  const multi = `<interaction_ask>{"questions":[{"title":"Step 1","options":["Fast","Safe"]},{"question":"Step 2","options":[{"label":"Yes"}]}]}</interaction_ask>`;
  assert.equal(
    sanitizeAssistantText(multi),
    "**Step 1**\n\n- **Fast**\n- **Safe**\n\n**Step 2**\n\n- **Yes**",
  );
});

test("sanitizeAssistantText ignores closing-tag literals inside JSON strings", () => {
  const raw = `<interaction_ask>{"questions":[{"display_message":"标签字面量","options":[{"label":"包含 </interaction_ask> 的选项","description":"合法字符串"}]}]}</interaction_ask>`;
  assert.equal(
    sanitizeAssistantText(raw),
    "**标签字面量**\n\n- **包含 </interaction_ask> 的选项** — 合法字符串",
  );
});

test("AssistantTextSanitizer preserves inline spans, fences, and indented code blocks", {
  concurrency: false,
}, () => {
  const tag = `"${SAMPLE_TAG}"`;
  const raw = [
    `单反引号 \`before ${tag}\` 结束`,
    `多反引号 \`\`before ${tag} after\`\` 结束`,
    "```xml",
    SAMPLE_TAG,
    "```",
    `    ${tag}`,
  ].join("\r\n");
  assert.equal(sanitizeAssistantText(raw), raw);
});

test("AssistantTextSanitizer separates rendered questions from immediate trailing text", () => {
  const raw = `${SAMPLE_TAG}后续`;
  const expected = `${EXPECTED_RENDER}\n\n后续`;
  assert.equal(sanitizeAssistantText(raw), expected);

  const sanitizer = new AssistantTextSanitizer();
  let accumulated = "";
  for (const ch of raw) {
    const next = accumulated + sanitizer.push(ch);
    assert.ok(next.startsWith(accumulated));
    accumulated = next;
  }
  accumulated += sanitizer.finish();
  assert.equal(accumulated, expected);
});

test("AssistantTextSanitizer stays monotonic across 128 deterministic UTF-8 byte split runs", () => {
  const literalStringTag = '{"questions":[{"display_message":"literal close","options":[{"label":"contains </interaction_ask>","description":"ok"}]}]}';
  const raw = [
    "开头🙂 with multibyte text",
    "`inline " + SAMPLE_TAG + "`",
    "```xml",
    SAMPLE_TAG,
    "```",
    "    " + SAMPLE_TAG,
    `<interaction_ask>${literalStringTag}</interaction_ask>后续`,
  ].join("\r\n");
  const expected = sanitizeAssistantText(raw);
  const bytes = Buffer.from(raw);
  let seed = 0x5eed1234;
  const nextRandom = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };

  for (let group = 0; group < 128; group += 1) {
    let offset = 0;
    let accumulated = "";
    const decoder = new StringDecoder("utf8");
    const sanitizer = new AssistantTextSanitizer();
    while (offset < bytes.length) {
      const width = group < 4 ? 1 : 1 + nextRandom() % 17;
      const chunk = decoder.write(bytes.subarray(offset, Math.min(bytes.length, offset + width)));
      offset += width;
      if (!chunk) continue;
      const next = accumulated + sanitizer.push(chunk);
      assert.ok(next.startsWith(accumulated), `split ${group} broke the monotonic prefix invariant`);
      accumulated = next;
    }
    const tail = decoder.end();
    if (tail) {
      const next = accumulated + sanitizer.push(tail);
      assert.ok(next.startsWith(accumulated));
      accumulated = next;
    }
    accumulated += sanitizer.finish();
    assert.equal(accumulated, expected, `split ${group} diverged from the one-shot result`);
    assert.equal(accumulated.includes("\uFFFD"), false, `split ${group} produced broken UTF-8`);
  }
});

const PRESENT_FILES_TAG = `<present_files>{"artifacts":[{"source":"/root/paseo-pair-link.txt","name":"Paseo 配对链接（含校验信息）"}]}</present_files>`;

const PRESENT_FILES_RENDER = [
  "**交付文件**",
  "- Paseo 配对链接（含校验信息）：`/root/paseo-pair-link.txt`",
].join("\n");

test("sanitizeAssistantText formats leaked present_files tags into a delivery list", () => {
  const raw = `文件已放这。\n\n${PRESENT_FILES_TAG}`;
  assert.equal(sanitizeAssistantText(raw), `文件已放这。\n\n${PRESENT_FILES_RENDER}`);
});

test("AssistantTextSanitizer streams present_files monotonically and keeps trailing text separate", () => {
  const raw = `${PRESENT_FILES_TAG}需要的话我可以继续。`;
  const expected = `${PRESENT_FILES_RENDER}\n\n需要的话我可以继续。`;
  assert.equal(sanitizeAssistantText(raw), expected);

  const sanitizer = new AssistantTextSanitizer();
  let accumulated = "";
  for (const ch of raw) {
    const next = accumulated + sanitizer.push(ch);
    assert.ok(next.startsWith(accumulated));
    accumulated = next;
  }
  accumulated += sanitizer.finish();
  assert.equal(accumulated, expected);
});

test("AssistantTextSanitizer preserves present_files tags it cannot parse", () => {
  const malformed = "正文\n<present_files>{not json}</present_files>\n后续";
  assert.equal(sanitizeAssistantText(malformed), malformed);

  const emptyArtifacts = "正文\n<present_files>{\"artifacts\":[]}</present_files>";
  assert.equal(sanitizeAssistantText(emptyArtifacts), emptyArtifacts);

  const missingSource = "正文\n<present_files>{\"artifacts\":[{\"name\":\"x\"}]}</present_files>";
  assert.equal(sanitizeAssistantText(missingSource), missingSource);

  const fenced = "```xml\n" + PRESENT_FILES_TAG + "\n```";
  assert.equal(sanitizeAssistantText(fenced), fenced);

  const heading = "<present_files 交付文件>";
  assert.equal(sanitizeAssistantText(heading), heading);
});

test("AssistantTextSanitizer handles both leaked tags in one message", () => {
  const raw = `${SAMPLE_TAG}\n\n${PRESENT_FILES_TAG}`;
  assert.equal(sanitizeAssistantText(raw), `${EXPECTED_RENDER}\n\n${PRESENT_FILES_RENDER}`);
});

test("AssistantTextSanitizer holds back partial open tags until the chunk completes", () => {
  for (const [head, tail, expected] of [
    ["<presen", `t_files>{"artifacts":["/tmp/a.txt"]}</present_files>`, "**交付文件**\n- `/tmp/a.txt`"],
    ["<inter", `action_ask>{"questions":[{"title":"Q","options":["A"]}]}</interaction_ask>`, "**Q**\n\n- **A**"],
  ] as const) {
    const sanitizer = new AssistantTextSanitizer();
    let out = sanitizer.push(head);
    assert.equal(out, "");
    out += sanitizer.push(tail);
    out += sanitizer.finish();
    assert.equal(out, expected);
  }
});

test("AssistantTextSanitizer renders adjacent leaked tags with a blank line between blocks", () => {
  const raw = `${SAMPLE_TAG}${PRESENT_FILES_TAG}`;
  assert.equal(sanitizeAssistantText(raw), `${EXPECTED_RENDER}\n\n${PRESENT_FILES_RENDER}`);
});

test("AssistantTextSanitizer accepts present_files variants: files alias and plain strings", () => {
  const filesAlias = `<present_files>{"files":[{"path":"/tmp/a.txt"}]}</present_files>`;
  assert.equal(sanitizeAssistantText(filesAlias), "**交付文件**\n- `/tmp/a.txt`");

  const plainStrings = `<present_files>{"artifacts":["/tmp/a.txt","/tmp/b.txt"]}</present_files>`;
  assert.equal(
    sanitizeAssistantText(plainStrings),
    "**交付文件**\n- `/tmp/a.txt`\n- `/tmp/b.txt`",
  );
});

test("AssistantTextSanitizer preserves present_files payloads with invalid entries", () => {
  for (const raw of [
    "<present_files></present_files>",
    "<present_files>{\"artifacts\":[123]}</present_files>",
    "<present_files>{\"artifacts\":\"not-an-array\"}</present_files>",
    "<present_files>{\"artifacts\":[{\"name\":\"only-name\"}]}</present_files>",
    "收尾 </present_files> 没有开标签",
  ]) {
    assert.equal(sanitizeAssistantText(raw), raw);
  }
});

test("AssistantTextSanitizer leaves present_files literals inside code and inside question payloads alone", () => {
  const inline = "标记是 `<present_files>{\"artifacts\":[\"/tmp/a\"]}</present_files>` 这样。";
  assert.equal(sanitizeAssistantText(inline), inline);

  const tildeFence = "~~~xml\n" + PRESENT_FILES_TAG + "\n~~~";
  assert.equal(sanitizeAssistantText(tildeFence), tildeFence);

  const indented = `    ${PRESENT_FILES_TAG}`;
  assert.equal(sanitizeAssistantText(indented), indented);

  const nestedLiteral = `<interaction_ask>{"questions":[{"title":"含 <present_files> 字样","options":["ok"]}]}</interaction_ask>`;
  assert.equal(
    sanitizeAssistantText(nestedLiteral),
    "**含 <present_files> 字样**\n\n- **ok**",
  );
});

test("AssistantTextSanitizer releases an oversized unclosed tag verbatim instead of buffering forever", () => {
  const filler = "a".repeat(40 * 1024);
  const raw = `<present_files>${filler}`;
  const sanitizer = new AssistantTextSanitizer();
  const out = sanitizer.push(raw) + sanitizer.finish();
  assert.equal(out, raw);
});

test("AssistantTextSanitizer stays monotonic for present_files across randomized UTF-8 byte splits", () => {
  const raw = `开头🙂\n\n${PRESENT_FILES_TAG}\n\n结尾`;
  const expected = sanitizeAssistantText(raw);
  const bytes = Buffer.from(raw);
  let seed = 0xc0ffee;
  const nextRandom = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  for (let group = 0; group < 64; group += 1) {
    let offset = 0;
    let accumulated = "";
    const decoder = new StringDecoder("utf8");
    const sanitizer = new AssistantTextSanitizer();
    while (offset < bytes.length) {
      const width = 1 + nextRandom() % 11;
      const chunk = decoder.write(bytes.subarray(offset, Math.min(bytes.length, offset + width)));
      offset += width;
      if (!chunk) continue;
      const next = accumulated + sanitizer.push(chunk);
      assert.ok(next.startsWith(accumulated), `split ${group} broke the monotonic prefix invariant`);
      accumulated = next;
    }
    const tail = decoder.end();
    if (tail) accumulated += sanitizer.push(tail);
    accumulated += sanitizer.finish();
    assert.equal(accumulated, expected, `split ${group} diverged from the one-shot result`);
  }
});

test("AssistantTextSanitizer reset drops buffered state between turns", () => {
  const sanitizer = new AssistantTextSanitizer();
  sanitizer.push("<presen");
  sanitizer.reset();
  assert.equal(sanitizer.push("普通文本"), "普通文本");
  assert.equal(sanitizer.finish(), "");
});
