import assert from "node:assert/strict";
import { StringDecoder } from "node:string_decoder";
import { test } from "node:test";
import { InteractionAskSanitizer, sanitizeAssistantText } from "../server/sanitize.js";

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

test("InteractionAskSanitizer keeps emitted output strictly monotonic when streaming char-by-char", () => {
  const raw = `扫描完成，结果如下。${SAMPLE_TAG}\n如需调整请告诉我。`;
  const sanitizer = new InteractionAskSanitizer();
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

test("InteractionAskSanitizer preserves code fences, inline code, invalid JSON, and unclosed tags", () => {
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

test("InteractionAskSanitizer supports multiple questions and string options", () => {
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

test("InteractionAskSanitizer preserves inline spans, fences, and indented code blocks", {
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

test("InteractionAskSanitizer separates rendered questions from immediate trailing text", () => {
  const raw = `${SAMPLE_TAG}后续`;
  const expected = `${EXPECTED_RENDER}\n\n后续`;
  assert.equal(sanitizeAssistantText(raw), expected);

  const sanitizer = new InteractionAskSanitizer();
  let accumulated = "";
  for (const ch of raw) {
    const next = accumulated + sanitizer.push(ch);
    assert.ok(next.startsWith(accumulated));
    accumulated = next;
  }
  accumulated += sanitizer.finish();
  assert.equal(accumulated, expected);
});

test("InteractionAskSanitizer stays monotonic across 128 deterministic UTF-8 byte split runs", () => {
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
    const sanitizer = new InteractionAskSanitizer();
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
