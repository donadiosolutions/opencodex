import { expect, test } from "bun:test";
import { disableResponsesRequestTimeout } from "../../src/server";

test("responses timeout helper disables Bun request timeout when available", () => {
  const req = new Request("http://localhost/v1/responses", { method: "POST" });
  const calls: Array<[Request, number]> = [];
  const server = {
    timeout(request: Request, seconds: number) {
      calls.push([request, seconds]);
    },
  };

  expect(disableResponsesRequestTimeout(req, server)).toBe(true);
  expect(calls).toEqual([[req, 0]]);
});

test("responses timeout helper is safe when the runtime hook is unavailable", () => {
  const req = new Request("http://localhost/v1/responses", { method: "POST" });

  expect(disableResponsesRequestTimeout(req, undefined)).toBe(false);
  expect(disableResponsesRequestTimeout(req, {
    timeout() {
      throw new Error("unsupported");
    },
  })).toBe(false);
});
