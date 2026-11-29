import assert from "node:assert/strict";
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
