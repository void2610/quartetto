import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
import { RowMenu } from "../src/row-menu.js";

function Menu() {
  const [open, setOpen] = useState(false);
  return (
    <RowMenu label="設定" open={open} onOpenChange={setOpen}>
      <button type="button">操作</button>
    </RowMenu>
  );
}

it("下端で開いた設定はボタンの上に収め、画面を広げたら下に配置する", () => {
  const v = render(<Menu />);
  const button = v.getByRole("button", { name: "設定" });
  button.getBoundingClientRect = () => new DOMRect(12, window.innerHeight - 42, 32, 32);
  fireEvent.click(button);
  const dialog = v.getByRole("dialog", { name: "設定" });
  Object.defineProperties(dialog, { offsetWidth: { value: 300 }, offsetHeight: { value: 240 } });
  fireEvent.resize(window);
  expect(dialog.style.left).toBe("8px");
  expect(dialog.style.top).toBe(`${window.innerHeight - 42 - 6 - 240}px`);
  button.getBoundingClientRect = () => new DOMRect(420, 24, 32, 32);
  fireEvent.resize(window);
  expect(dialog.style.top).toBe("62px");
  expect(dialog.style.left).toBe("152px");
});
