// Unit tests for the ask_user request shape, answer sanitizing, answer text, and CLI `Header=answer` parsing.
import { describe, expect, it } from "vitest";
import { parseAnswers } from "../../cli/args.ts";
import { z } from "zod";
import { AskUserInput, formatAnswers, permissionRequestOf, questionAnswers, timelineToolItem } from "../../host/tool-requests.ts";

const request = permissionRequestOf("perm-1", "ask_user", {
  questions: [
    { question: "Pick a color", header: "Color", options: [{ label: "red", description: "warm" }], multiSelect: true },
    { question: "Why?", header: "Reason", allowOther: false },
  ],
});

describe("ask_user requests", () => {
  it("is a question with every default filled in", () => {
    expect(request).toEqual({
      id: "perm-1",
      provider: "pi",
      kind: "question",
      name: "ask_user",
      title: "Pick a color",
      input: {
        questions: [
          { question: "Pick a color", header: "Color", options: [{ label: "red", description: "warm" }], multiSelect: true, allowOther: true },
          { question: "Why?", header: "Reason", options: [], multiSelect: false, allowOther: false },
        ],
      },
      detail: { type: "unknown" },
      actions: [],
    });
  });

  it("falls back to the generic tool shape for malformed input instead of throwing", () => {
    for (const input of [{}, { questions: [] }, { questions: [{ header: "x" }] }, { questions: "nope" }]) {
      expect(permissionRequestOf("perm-2", "ask_user", input)).toMatchObject({ kind: "tool", name: "ask_user", title: "ask_user" });
    }
    expect(timelineToolItem("ask_user", { questions: null } as never)).toMatchObject({ name: "ask_user" });
  });

  it("rejects headers that would break Header=value or one-line answers, and trims them", () => {
    for (const header of ["a=b", "a\nb", "a\rb", "   ", "x".repeat(41)]) {
      expect(permissionRequestOf("perm-4", "ask_user", { questions: [{ question: "q", header }] }).kind).toBe("tool");
    }
    expect(permissionRequestOf("perm-4", "ask_user", { questions: [{ question: "q", header: " DB " }] }).input).toMatchObject({
      questions: [{ header: "DB" }],
    });
  });

  it("uses the first question's first line as a short title", () => {
    const title = (question: string) => permissionRequestOf("perm-5", "ask_user", { questions: [{ question, header: "H" }] }).title;
    expect(title("  Pick one\nmore detail\r\nand more")).toBe("Pick one");
    expect(title("x".repeat(160))).toBe("x".repeat(160));
    expect(title("x".repeat(161))).toBe(`${"x".repeat(157)}...`);
    expect(title(`${"a".repeat(156)}\u{1F600}bbbb`)).toBe(`${"a".repeat(156)}...`);
  });

  it("describes every input field for the model", () => {
    const schema = z.toJSONSchema(AskUserInput, { io: "input" }) as any;
    const question = schema.properties.questions.items;
    expect(schema.properties.questions.description).toBeTruthy();
    for (const key of ["question", "header", "options", "multiSelect", "allowOther"]) expect(question.properties[key].description).toBeTruthy();
    for (const key of ["label", "description"]) expect(question.properties.options.items.properties[key].description).toBeTruthy();
  });

  it("keeps only known headers with string answers", () => {
    expect(questionAnswers(request, { answers: { Color: "red", Reason: 3, Other: "x" } })).toEqual({ Color: "red" });
    // JSON keeps `__proto__` as an own key (an object literal would set the prototype instead).
    expect(questionAnswers(request, { answers: JSON.parse('{"Color":"red","__proto__":"y"}') })).toEqual({ Color: "red" });
    const proto = permissionRequestOf("perm-3", "ask_user", { questions: [{ question: "q", header: "__proto__" }] });
    const answered = questionAnswers(proto, { answers: JSON.parse('{"__proto__":"y"}') })!;
    expect(Object.hasOwn(answered, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(answered)).toBe(Object.prototype);
    expect(formatAnswers(proto.input.questions as never, answered)).toBe("The user answered:\n__proto__ (q): y");
    for (const bad of [undefined, null, "x", [], {}, { answers: null }, { answers: ["red"] }, { answers: { Other: "x" } }, { answers: { Color: 1 } }]) {
      expect(questionAnswers(request, bad)).toBeNull();
    }
    expect(questionAnswers(request, { answers: { Color: "" } })).toEqual({ Color: "" });
  });

  it("clips at 10,000 code units without splitting a surrogate pair", () => {
    const exact = "b".repeat(10_000);
    expect(questionAnswers(request, { answers: { Color: `${exact}more` } })!.Color).toBe(exact);
    const split = `${"a".repeat(9_999)}\u{1F600}`;
    expect(questionAnswers(request, { answers: { Color: split } })!.Color).toBe("a".repeat(9_999));
    const whole = `${"a".repeat(9_998)}\u{1F600}x`;
    expect(questionAnswers(request, { answers: { Color: whole } })!.Color).toBe(`${"a".repeat(9_998)}\u{1F600}`);
  });

  it("tells the model each header, question and answer", () => {
    expect(formatAnswers(request.input.questions as never, { Color: "red" })).toBe(
      "The user answered:\nColor (Pick a color): red\nReason (Why?): (no answer)",
    );
  });
});

describe("parseAnswers", () => {
  it("splits each argument at the first =", () => {
    expect(parseAnswers(["DB=postgres", "Query=a=b", "Empty="])).toEqual({ DB: "postgres", Query: "a=b", Empty: "" });
  });

  it("refuses arguments without a header", () => {
    expect(() => parseAnswers(["novalue"])).toThrow(/Header=answer/);
    expect(() => parseAnswers(["=x"])).toThrow(/Header=answer/);
  });

  it("refuses a header given twice and keeps __proto__ as an own key", () => {
    expect(() => parseAnswers(["DB=a", "DB=b"])).toThrow(/"DB" is answered twice/);
    const answers = parseAnswers(["__proto__=x"]);
    expect(Object.hasOwn(answers, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(answers)).toBe(Object.prototype);
  });
});
