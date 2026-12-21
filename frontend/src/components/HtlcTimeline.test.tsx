import { render, screen, within } from "@testing-library/react";
import { describe, test, expect } from "vitest";
import HtlcTimeline from "./HtlcTimeline";
import { canTransition } from "@oversync/sdk";

const baseTx = {
  id: "order-1",
  txHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  fromNetwork: "Ethereum",
  toNetwork: "Stellar",
  fromToken: "ETH",
  toToken: "XLM",
  amount: "1",
  estimatedAmount: "100",
  status: "src_locked",
  timestamp: Date.now(),
  direction: "eth-to-xlm" as const,
};

describe("HtlcTimeline reachable outcomes", () => {
  test("renders a collapsible read-only explanation from a branching state", () => {
    render(<HtlcTimeline tx={baseTx} />);

    expect(screen.getByText("Possible outcomes from this order state")).toBeInTheDocument();
    expect(screen.getByText("Read-only explanation")).toBeInTheDocument();
    expect(screen.getByText(/No transaction is submitted or suggested/i)).toBeInTheDocument();

    const outcomes = screen.getByTestId("reachable-outcomes");
    expect(within(outcomes).getByText("Possible outcome: completed")).toBeInTheDocument();
    expect(within(outcomes).getByText("Possible outcome: refunded")).toBeInTheDocument();
    expect(within(outcomes).getByText("Possible outcome: failed")).toBeInTheDocument();

    const paths = screen.getAllByTestId("possible-path");
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const labels = Array.from(path.querySelectorAll("span.rounded")).map((node) =>
        (node.textContent ?? "").trim()
      );
      for (let i = 0; i < labels.length - 1; i++) {
        expect(
          canTransition(
            labels[i].replace(/ /g, "_") as Parameters<typeof canTransition>[0],
            labels[i + 1].replace(/ /g, "_") as Parameters<typeof canTransition>[1]
          )
        ).toBe(true);
      }
    }
  });

  test("keeps possible steps visually distinct from observed progress", () => {
    const { container } = render(<HtlcTimeline tx={baseTx} />);

    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getAllByTestId("possible-path")[0].className).toContain("text-slate-500");
  });

  test("handles completed terminal state without suggesting actions", () => {
    render(<HtlcTimeline tx={{ ...baseTx, status: "completed" }} />);

    expect(screen.getByTestId("reachable-terminal")).toHaveTextContent(
      /terminal state "completed"/i
    );
    expect(screen.queryByTestId("reachable-outcomes")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  test("handles refunded terminal state without suggesting actions", () => {
    render(<HtlcTimeline tx={{ ...baseTx, status: "refunded" }} />);

    expect(screen.getByTestId("reachable-terminal")).toHaveTextContent(
      /terminal state "refunded"/i
    );
    expect(screen.queryByTestId("reachable-outcomes")).not.toBeInTheDocument();
  });

  test("handles unknown status without suggesting actions", () => {
    render(<HtlcTimeline tx={{ ...baseTx, status: "mystery_state" }} />);

    expect(screen.getByTestId("reachable-unknown")).toHaveTextContent(
      /not recognized by the order state machine/i
    );
    expect(screen.queryByTestId("reachable-outcomes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("possible-path")).not.toBeInTheDocument();
  });
});
