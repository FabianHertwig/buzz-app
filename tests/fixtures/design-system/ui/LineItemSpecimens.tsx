import { type ReactNode, useState } from "react";
import {
  ChatCircleIcon,
  HashIcon,
  LockIcon,
  ThreadIcon,
  UserIcon,
} from "../../../../src/shared/design-system/icons";
import { AvatarStack } from "../../../../src/shared/design-system/ui/AvatarStack";
import { Badge } from "../../../../src/shared/design-system/ui/Badge";
import { IconTile } from "../../../../src/shared/design-system/ui/IconTile";
import { LineItem } from "../../../../src/shared/design-system/ui/LineItem";
import { ViewTabs } from "../../../../src/shared/design-system/ui/ViewTabs";
import { ExamplePreview } from "./ExamplePreview";

const person = (name: string) => ({
  id: name,
  name,
  shape: "circle" as const,
});
type Row = {
  id: string;
  leading: ReactNode;
  title: string;
  context?: string;
  label?: string;
  detail: string;
  faces?: ReturnType<typeof person>[];
  time: string;
  unread?: boolean;
};
const rows: readonly Row[] = [
  {
    id: "alex",
    leading: <UserIcon size={16} aria-hidden="true" />,
    title: "Alex Rivera",
    detail: "Perfect, see you at 3",
    time: "9m",
  },
  {
    id: "group",
    leading: 3,
    title: "Sam, Jordan and Robin",
    detail: "Sam: Lunch outside?",
    time: "3h",
  },
  {
    id: "hiring",
    leading: <LockIcon size={16} aria-hidden="true" />,
    title: "design-hiring",
    label: "Mentioned you",
    detail: "Jordan: Can you take the last interview?",
    faces: [person("Jordan Lee")],
    time: "14m",
    unread: true,
  },
  {
    id: "icons",
    leading: <ThreadIcon size={16} aria-hidden="true" />,
    title: "Do we still need filled icons?",
    context: "in icon-library",
    detail: "You: I'd drop them everywhere but the sidebar",
    time: "2h",
  },
  {
    id: "launch",
    leading: <HashIcon size={16} aria-hidden="true" />,
    title: "spring-launch",
    detail: "Robin: Press kit is final",
    faces: [person("Robin Patel"), person("Casey Kim"), person("Sam Okafor")],
    time: "35m",
    unread: true,
  },
];

function Items({
  items,
  compact = false,
}: {
  items: readonly Row[];
  compact?: boolean;
}) {
  const [highlighted, setHighlighted] = useState(items[0]?.id);
  return (
    <div className="flex w-full max-w-xl flex-col">
      {items.map((row) => (
        <LineItem
          key={row.id}
          leading={<IconTile>{row.leading}</IconTile>}
          title={row.title}
          context={row.context}
          label={row.label && <Badge>{row.label}</Badge>}
          detail={compact ? undefined : row.detail}
          people={
            row.faces && <AvatarStack items={row.faces} size="mini" max={2} />
          }
          time={row.time}
          unread={!!row.unread}
          highlighted={row.id === highlighted}
          onPointerEnter={() => setHighlighted(row.id)}
        />
      ))}
    </div>
  );
}

const crowded: Row = {
  id: "crowded",
  leading: <ThreadIcon size={16} aria-hidden="true" />,
  title:
    "Figure out why the preview flickers when a very long title meets a narrow window",
  context: "in canvas-feedback",
  label: "Mentioned you",
  detail:
    "Casey: Reproduced it. The title was measured before the fonts loaded, so the row grew by one line",
  faces: ["Casey Kim", "Robin Patel", "Sam Okafor", "Taylor Brooks"].map(
    person,
  ),
  time: "55m",
  unread: true,
};

const code = `<LineItem
  leading={<IconTile><HashIcon size={16} /></IconTile>}
  title="spring-launch"
  label={<Badge>Mentioned you</Badge>}
  detail="Robin: Press kit is final"
  people={<AvatarStack items={authors} size="mini" max={2} />}
  time={<RelativeTime time={at} format="short" />}
  unread
/>`;

export function LineItemSpecimens() {
  return (
    <div className="component-specimen-stack">
      {[
        {
          label: "With details",
          note: "For search results, where the detail shows what matched.",
          node: <Items items={rows} />,
        },
        {
          label: "One line",
          note: "For browsing, where recognizing a name is enough. Leave out the detail.",
          node: <Items items={rows} compact />,
        },
        {
          label: "Everything at once",
          note: "The title shortens, and the place stays readable. The end never moves.",
          node: <Items items={[crowded]} />,
        },
      ].map(({ label, note, node }) => (
        <section key={label} className="component-specimen-group">
          <h2 className="text-label text-primary">{label}</h2>
          <p className="m-0 text-body-sm text-secondary">{note}</p>
          <ExamplePreview label={label} code={code}>
            {node}
          </ExamplePreview>
        </section>
      ))}
    </div>
  );
}

export function IconTileSpecimens() {
  return (
    <div className="flex items-center gap-3">
      <IconTile>
        <HashIcon size={16} aria-hidden="true" />
      </IconTile>
      <IconTile title="3 other participants">3</IconTile>
      <IconTile size="small">
        <ChatCircleIcon size={14} aria-hidden="true" />
      </IconTile>
    </div>
  );
}

const names: Record<string, string> = {
  recent: "Recent",
  unread: "Unread",
  channels: "Channels",
  archived: "Archived",
};

export function ViewTabsSpecimen() {
  const [order, setOrder] = useState(Object.keys(names));
  const [value, setValue] = useState("");
  return (
    <ViewTabs
      aria-label="Views"
      first={{ id: "", label: "Overview", name: "Overview" }}
      tabs={order.map((id) => ({
        id,
        label: names[id],
        name: names[id] ?? id,
      }))}
      value={value}
      onValueChange={setValue}
      onReorder={setOrder}
    />
  );
}
