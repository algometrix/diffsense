import { describe, expect, test } from "vitest";
import { decoratorsAbove, isTestFile, routeStarts } from "../src/routes.js";

const lines = (...text: string[]): string[] => text;

describe("routeStarts", () => {
  test("reads a route decorator whose arguments span lines", () => {
    const code = lines(
      "    return x", //                                   1
      "@router.post(", //                                 2
      '    "/invoices/{invoice_id}/pay",', //               3
      "    response_model=Invoice,", //                     4
      '    tags=["invoices"],', //                           5
      ")", //                                               6
      "async def pay_invoice(invoice_id: int):", //         7
    );
    expect(routeStarts(code, 7)).toEqual([{ kind: "API request", text: "POST /invoices/{invoice_id}/pay" }]);
  });

  test("reads a one-line decorator, a path= argument, and stops at the code above", () => {
    const code = lines("@app.get(path='/a')", "def a():", "    return 1", "@log_calls", "@router.delete('/b/{id}')", "def b():");
    expect(routeStarts(code, 2)).toEqual([{ kind: "API request", text: "GET /a" }]);
    expect(routeStarts(code, 6)).toEqual([{ kind: "API request", text: "DELETE /b/{id}" }]);
    expect(decoratorsAbove(code, 6)).toEqual(["@log_calls", "@router.delete('/b/{id}')"]);
  });

  test("a path held in a name is shown as that name", () => {
    const code = lines("@router.post(", '    ROUTES["create_invoice"],', "    tags=['invoices'],", ")", "async def create_invoice(");
    expect(routeStarts(code, 5)).toEqual([{ kind: "API request", text: 'POST ROUTES["create_invoice"]' }]);
  });

  test("a function with no route decorator has no start", () => {
    expect(routeStarts(lines("x = 1", "", "@staticmethod", "def f():"), 4)).toEqual([]);
    expect(routeStarts(lines("def f():"), 1)).toEqual([]);
  });
});

describe("isTestFile", () => {
  test("knows test folders and test file names", () => {
    expect(["tests/repo/test_orders.py", "app/test_x.py", "app/x_test.py", "conftest.py"].map(isTestFile)).toEqual([true, true, true, true]);
    expect(["app/routes.py", "app/testing_helpers.py", "app/contest.py"].map(isTestFile)).toEqual([false, false, false]);
  });
});
