import { useState } from "react";
import { Avatar } from "../../../../src/shared/design-system/ui/Avatar";
import {
  ReorderHandle,
  ReorderItem,
  ReorderList,
} from "../../../../src/shared/design-system/ui/Reorder";
import { ExamplePreview } from "./ExamplePreview";

const same = (value: string) => value;

const listCode = `<ReorderList aria-label="Sections" values={order} onReorder={setOrder} labelOf={nameOf}>
  {order.map((id) => (
    <ReorderItem key={id} value={id} handle>
      <ReorderHandle />
      {nameOf(id)}
    </ReorderItem>
  ))}
</ReorderList>`;

const tabsCode = `<ReorderList as="div" axis="x" role="tablist" aria-label="Views" values={order} onReorder={setOrder} labelOf={nameOf}>
  {order.map((id) => (
    <ReorderItem key={id} as="button" role="tab" value={id} aria-selected={id === selected} onClick={() => setSelected(id)}>
      {nameOf(id)}
    </ReorderItem>
  ))}
</ReorderList>`;

const gridCode = `<ReorderList axis="xy" aria-label="People" values={order} onReorder={setOrder} labelOf={nameOf}>
  {order.map((id) => (
    <ReorderItem key={id} value={id}>…</ReorderItem>
  ))}
</ReorderList>`;

function ListExample() {
  const [order, setOrder] = useState([
    "Recent",
    "Unread",
    "Channels",
    "Archived",
  ]);
  return (
    <ReorderList
      className="m-0 flex w-full max-w-80 list-none flex-col p-0"
      aria-label="Sections"
      values={order}
      onReorder={setOrder}
      labelOf={same}
    >
      {order.map((name) => (
        <ReorderItem
          key={name}
          value={name}
          handle
          className="flex min-h-10 items-center gap-2 rounded-row px-2 text-body-sm text-primary"
        >
          <ReorderHandle />
          {name}
        </ReorderItem>
      ))}
    </ReorderList>
  );
}

function TabsExample() {
  const [order, setOrder] = useState(["Recent", "Unread", "Channels", "DMs"]);
  const [selected, setSelected] = useState("Recent");
  return (
    <ReorderList
      as="div"
      axis="x"
      role="tablist"
      className="flex max-w-full gap-1"
      aria-label="Views"
      values={order}
      onReorder={setOrder}
      labelOf={same}
    >
      {order.map((name) => (
        <ReorderItem
          key={name}
          as="button"
          role="tab"
          value={name}
          aria-selected={name === selected}
          onClick={() => setSelected(name)}
          className={`min-h-8 rounded-control px-3 text-label-sm ${name === selected ? "bg-affordance-subtle text-primary" : "text-secondary"}`}
        >
          {name}
        </ReorderItem>
      ))}
    </ReorderList>
  );
}

function GridExample() {
  const [order, setOrder] = useState([
    "Alex Rivera",
    "Sam Okafor",
    "Jordan Lee",
    "Robin Patel",
    "Casey Kim",
    "Taylor Brooks",
  ]);
  return (
    <ReorderList
      axis="xy"
      className="m-0 grid w-full max-w-96 list-none grid-cols-2 gap-2 p-0 sm:grid-cols-3"
      aria-label="People"
      values={order}
      onReorder={setOrder}
      labelOf={same}
    >
      {order.map((name) => (
        <ReorderItem
          key={name}
          value={name}
          className="flex flex-col items-center gap-2 rounded-row bg-affordance-subtle px-2 py-4 text-body-sm text-primary"
        >
          <Avatar alt="" fallback={name} />
          {name.split(" ")[0]}
        </ReorderItem>
      ))}
    </ReorderList>
  );
}

export function ReorderSpecimens() {
  return (
    <div className="component-specimen-stack">
      {[
        {
          label: "List, by its handle",
          note: "Use a handle when rows have their own controls, or when people scroll the list by touch.",
          code: listCode,
          Example: ListExample,
        },
        {
          label: "Tabs, by the whole tab",
          note: "Pressing a tab still selects it. From the keyboard, Enter selects and Space picks up.",
          code: tabsCode,
          Example: TabsExample,
        },
        {
          label: "Grid, by the whole item",
          note: "Items move across rows. Space picks one up, and the arrow keys move it in any direction.",
          code: gridCode,
          Example: GridExample,
        },
      ].map(({ label, note, code, Example }) => (
        <section key={label} className="component-specimen-group">
          <h2 className="text-label text-primary">{label}</h2>
          <p className="m-0 text-body-sm text-secondary">{note}</p>
          <ExamplePreview label={label} code={code}>
            <Example />
          </ExamplePreview>
        </section>
      ))}
    </div>
  );
}
