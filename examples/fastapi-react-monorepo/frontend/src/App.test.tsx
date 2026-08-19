import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";

import { App } from "./App";

test("renders the reference application", () => {
  render(<App />);

  expect(
    screen.getByRole("heading", { name: "FastAPI and React monorepo" }),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/deterministic build, test, and health/i),
  ).toBeInTheDocument();
});
