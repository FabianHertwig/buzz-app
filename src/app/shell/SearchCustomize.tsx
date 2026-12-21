import { DotsThreeIcon } from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSection,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  ReorderHandle,
  ReorderItem,
  ReorderList,
} from "../../shared/design-system/ui/Reorder";
import {
  arrangeSearch,
  forgetSearch,
  resetSearchLayout,
  SECTION_ROW_CHOICES,
  SECTION_ROWS,
  type SearchDisplay,
  type SearchLayout,
  type SearchViewId,
  type ViewTuning,
} from "../../features/search/layout";

export const VIEW_LABELS: Record<SearchViewId, string> = {
  recent: "Recent",
  unread: "Unread",
  channels: "Channels",
  dms: "DMs",
  chats: "Chats",
  archived: "Archived",
};
const modes = [
  { id: "browse", label: "Browse", when: "while browsing" },
  { id: "search", label: "Search", when: "in search results" },
] as const;
const displays: { id: keyof SearchDisplay; label: string }[] = [
  { id: "preview", label: "Preview" },
  { id: "message", label: "Details" },
  { id: "people", label: "People" },
  { id: "place", label: "Channel" },
  { id: "labels", label: "Labels" },
  { id: "time", label: "Time" },
];
const toggled = (ids: readonly string[], id: string) =>
  ids.includes(id) ? ids.filter((one) => one !== id) : [...ids, id];

/** What one view does differently, wherever it shows. */
function ViewMenu({
  id,
  label,
  layout,
  onChange,
}: {
  id: string;
  label: string;
  layout: SearchLayout;
  onChange: (next: SearchLayout) => void;
}) {
  const own = layout.tuned[id] ?? {};
  const tune = (next: ViewTuning) =>
    onChange({
      ...layout,
      tuned: { ...layout.tuned, [id]: { ...own, ...next } },
    });
  return (
    <MenuRoot>
      <MenuTrigger
        render={(props) => (
          <IconButton
            {...props}
            size="sm"
            aria-label={`${label} settings`}
            icon={<DotsThreeIcon size={16} aria-hidden="true" />}
          />
        )}
      />
      <MenuPopup align="end" size="compact" aria-label={`${label} settings`}>
        {layout.saved.some((one) => one.id === id) ? (
          <MenuItem
            tone="danger"
            onClick={() => onChange(forgetSearch(layout, id))}
          >
            Delete saved search
          </MenuItem>
        ) : (
          <>
            <MenuSection>
              <MenuGroupLabel>Sort by</MenuGroupLabel>
              <MenuRadioGroup
                value={own.sort ?? "latest"}
                onValueChange={(sort) =>
                  tune({ sort: sort === "name" ? "name" : "latest" })
                }
              >
                <MenuRadioItem value="latest">Latest</MenuRadioItem>
                <MenuRadioItem value="name">Name</MenuRadioItem>
              </MenuRadioGroup>
            </MenuSection>
            <MenuSection>
              <MenuGroupLabel>Rows on Overview</MenuGroupLabel>
              <MenuRadioGroup
                value={own.rows ?? SECTION_ROWS}
                onValueChange={(rows) => tune({ rows: Number(rows) })}
              >
                {SECTION_ROW_CHOICES.map((rows) => (
                  <MenuRadioItem key={rows} value={rows}>
                    {rows}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSection>
          </>
        )}
      </MenuPopup>
    </MenuRoot>
  );
}

/** Arrange search by hand. Every change shows at once in the list beside it. */
export function SearchCustomize({
  layout,
  onChange,
  onDone,
}: {
  layout: SearchLayout;
  onChange: (next: SearchLayout) => void;
  onDone: () => void;
}) {
  const labelOf = (id: string) =>
    layout.saved.find((one) => one.id === id)?.label ??
    VIEW_LABELS[id as SearchViewId] ??
    id;
  return (
    <section
      className="search-customize text-body-sm"
      aria-label="Customize search"
    >
      <header className="search-customize-head">
        <h2 className="m-0 text-label">Customize</h2>
        <Button variant="subtle" size="sm" onClick={onDone}>
          Done
        </Button>
      </header>
      <div className="search-customize-columns" aria-hidden="true">
        <span>Show</span>
        {modes.map(({ id, label }) => (
          <span key={id}>{label}</span>
        ))}
      </div>
      <ul className="search-customize-list">
        {displays.map((display) => (
          <li key={display.id}>
            <span className="search-customize-name">{display.label}</span>
            {modes.map((mode) => (
              <span className="search-customize-check" key={mode.id}>
                <Checkbox
                  size="sm"
                  label={
                    <span className="sr-only">
                      {display.label} {mode.when}
                    </span>
                  }
                  checked={layout[mode.id][display.id]}
                  onCheckedChange={(on) =>
                    onChange({
                      ...layout,
                      [mode.id]: { ...layout[mode.id], [display.id]: on },
                    })
                  }
                />
              </span>
            ))}
          </li>
        ))}
      </ul>
      <div className="search-customize-columns" aria-hidden="true">
        <span>Views</span>
        <span>Overview</span>
        <span>Tab</span>
      </div>
      <ReorderList
        className="search-customize-list"
        aria-label="Order of views"
        values={[...layout.order]}
        labelOf={labelOf}
        onReorder={(ids) => onChange(arrangeSearch(layout, ids))}
      >
        {layout.order.map((id) => {
          const label = labelOf(id);
          return (
            <ReorderItem key={id} value={id} handle>
              <ReorderHandle />
              <span className="search-customize-name">{label}</span>
              <span className="search-customize-more">
                <ViewMenu
                  id={id}
                  label={label}
                  layout={layout}
                  onChange={onChange}
                />
              </span>
              <span className="search-customize-check">
                {/* A saved search runs when chosen, so it has no rows to
                    stack on Overview. */}
                {id in VIEW_LABELS && (
                  <Checkbox
                    size="sm"
                    label={
                      <span className="sr-only">Show {label} on Overview</span>
                    }
                    checked={layout.overview.includes(id)}
                    onCheckedChange={() =>
                      onChange({
                        ...layout,
                        overview: toggled(layout.overview, id),
                      })
                    }
                  />
                )}
              </span>
              <span className="search-customize-check">
                <Checkbox
                  size="sm"
                  label={<span className="sr-only">Show {label} as a tab</span>}
                  checked={layout.tabs.includes(id)}
                  onCheckedChange={() =>
                    onChange({ ...layout, tabs: toggled(layout.tabs, id) })
                  }
                />
              </span>
            </ReorderItem>
          );
        })}
      </ReorderList>
      <footer className="search-customize-foot">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onChange(resetSearchLayout(layout))}
        >
          Reset to default
        </Button>
      </footer>
    </section>
  );
}
