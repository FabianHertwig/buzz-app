import {
  PluginListingIcon,
  PluginRowContent,
} from "../features/marketplace/PluginListingRow";
import {
  sorts as communitySorts,
  type Sort as CommunitySort,
} from "../bundled/community-marketplace/catalog";
import shelfStyles from "./PluginShelf.module.css";
import { MarketplaceMediaCarousel } from "./MarketplaceDemo";
import { PluginDetailHeader } from "./PluginDetailHeader";
import type {
  MarketplaceSnapshot,
  RenderMarketplaceGroup,
} from "../bundled/community-marketplace/embedding";
import { Dialog } from "../shared/design-system/ui/Dialog";
import { behindModal } from "../shared/design-system/overlayLayer";
import {
  PublisherCategoryIcon,
  PublisherMarketplace,
  publisherSearchMatcher,
  usePublisherCatalog,
  usePublisherInstallCounts,
} from "./PublisherMarketplace";
import {
  publisherCatalogEnabled,
  publisherCatalogName,
  marketplaceCategory,
  marketplaceSlug,
  communityMarketplaceSlug,
} from "../features/marketplace/publisher-catalog";
import type { UrlPluginSource } from "../features/navigation/targets";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../shared/design-system/ui/PanelHeader";
import type { PagesReader } from "../features/pages/service";
import { PluginsMarketplace, marketplacePluginId } from "./PluginsMarketplace";
import type {
  AdminAccessReader,
  AdminAccessState,
} from "../bundled/admin-access";
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotion,
  type HTMLMotionProps,
} from "motion/react";
import { SidebarNavigation } from "../shared/design-system/ui/SidebarNavigation";
import { CommunityAddress } from "./CommunityAddress";
import type { Agents } from "../features/agents/service";
import type {
  DecisionsService,
  RegisteredProvider,
} from "../features/decisions/service";
import { DecisionsSettings } from "./DecisionsSettings";
import type {
  RegisteredSpeechProvider,
  SpeechService,
} from "../features/speech/service";
import { SpeechSettings } from "./SpeechSettings";
import { Header, InlineHeader } from "../shared/design-system/ui/Header";
import { ToastNotice } from "../shared/design-system/ui/Toast";
import { Panel } from "../shared/design-system/ui/Panel";
import { NavigationItem } from "../shared/design-system/ui/NavigationItem";
import { NavigationSection } from "../shared/design-system/ui/NavigationSection";
import { Badge } from "../shared/design-system/ui/Badge";
import { Button } from "../shared/design-system/ui/Button";
import { PluginMenu } from "./PluginMenu";
import type { StoreSession } from "../plugins/community-store";
import { Tooltip } from "../shared/design-system/ui/Tooltip";
import { IconButton } from "../shared/design-system/ui/IconButton";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { Tabs } from "../shared/design-system/ui/Tabs";
import { Select } from "../shared/design-system/ui/Select";
import { SearchField } from "../shared/design-system/ui/SearchField";
import { EmptyState } from "../shared/design-system/ui/EmptyState";
import {
  Fragment,
  forwardRef,
  type RefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { RecoveryScreen } from "./RecoveryScreen";
import styles from "./Settings.module.css";
import type { PluginPageTab } from "./navigation";
import {
  CaretLeftIcon,
  CheckCircleIcon,
  ListBulletsIcon,
  MagnifyingGlassIcon,
  SquaresFourIcon,
  PuzzleIcon,
  SidebarRightIcon,
} from "../shared/design-system/icons/index";
import {
  sharedPluginUpdateChecks,
  pluginUpdateAvailable,
  type PluginUpdateChecks,
} from "../plugins/update-checks";
import { canRetryPlugin, type PluginManager } from "../plugins/manager";
import type { Catalog, PluginInfo } from "../plugins/types";
import type { Communities, Membership } from "../features/communities/service";
import { PluginImport } from "./PluginImport";
import { PluginUpdateFailure } from "./PluginUpdates";
import { AgentPluginRequests } from "./AgentPluginRequests";
import {
  ManagedPluginUpdate,
  searchManagedPlugins,
  managedPluginListing,
  ManagedPlugins,
  UrlPluginInstallReview,
  UrlPluginDetails,
} from "./ManagedPlugins";
import {
  managedBy,
  managedLabel,
  offeredManaged,
  pendingManaged,
} from "../plugins/managed";
import {
  PluginCards,
  PluginShelf,
  PluginShelfHeading,
  pluginCardPreviewSize,
  pluginPreviewSize,
  formatInstallCount,
} from "./PluginShelf";
import { RecommendationCount } from "./RecommendationCount";
import {
  isUrlInstallSource,
  type PluginInstallRequest,
  type PluginInstallRequests,
} from "../plugins/installer";
import { PluginReadme } from "./PluginReadme";
import {
  accessMessage,
  isRequiredPlugin,
  listedPlugin,
  pluginToggleDisabled,
  restrictedPlugin,
} from "./plugin-rules";
import { bundledReadmes } from "../bundled/readmes";
import { bundledIcons } from "../bundled/icons";
import { bundledPluginScreenshots } from "../bundled/screenshots";
import type { Identity } from "../features/identity/service";
import { ProfileSettings } from "./ProfileSettings";
import { IdentitySettings } from "./IdentitySettings";
import { SecuritySettings } from "./SecuritySettings";
import type { FederatedIdentity } from "../features/federated-identity/service";
import { CommunityLocalSettings } from "./CommunityLocalSettings";

import type { Appearance } from "../shared/theme/service";
import { AppearanceSettings } from "./AppearanceSettings";
import { NotificationSettings } from "./NotificationSettings";
import type { NotificationsService } from "../features/notifications/service";
import type { ShortcutsService } from "../features/shortcuts/service";
import type { ShortcutBindings } from "../features/shortcuts/preferences";
import { ShortcutSettings } from "./ShortcutSettings";
import { DeveloperSettings } from "./DeveloperSettings";
import { AgentSettings } from "./AgentSettings";
import { pluginSection as replaceableSection } from "../features/agent-harness/sections";
import type { SettingsCards } from "../features/settings/service";
import { OwnedContribution } from "../plugins/OwnedContribution";
import type { Updates } from "../features/updates/updates";
import { UpdateSettings } from "../features/updates/UpdateSettings";
import { CommunityDepartureSettings } from "./CommunityDepartureSettings";
import {
  developerMode,
  settingsSections,
  type SettingsSection,
} from "./settings-sections";
import { SettingsSectionLink } from "../features/navigation/SettingsSectionLink";

import {
  pluginCategoryDefinitions,
  pluginCategoryLabel,
  pluginCategoryIcon,
} from "./plugin-categories";
import { scrollport } from "./scrollport";

// Exit animations retain DOM briefly; retired results must stop accepting focus.
const PluginListEntry = forwardRef<HTMLDivElement, HTMLMotionProps<"div">>(
  function PluginListEntry(props, ref) {
    const present = useIsPresent();
    return (
      <motion.div
        {...props}
        ref={ref}
        inert={!present}
        aria-hidden={!present || undefined}
      />
    );
  },
);

const pluginTabs = [
  {
    value: "marketplace",
    label: "Browse",
    panelId: "plugin-results-marketplace",
  },
  {
    value: "installed",
    label: "Installed",
    panelId: "plugin-results-installed",
  },
] as const;

const nativePluginTabs = [
  { value: "all", label: "All", panelId: "plugin-results-all" },
  {
    value: "installed",
    label: "Installed",
    panelId: "plugin-results-installed",
  },
] as const;

const marketplaceTitle = publisherCatalogEnabled
  ? publisherCatalogName
  : "Marketplace";

const nativePluginPanels = [
  ...nativePluginTabs,
  {
    value: "community",
    label: "Community plugins",
    panelId: "plugin-results-community",
  },
  { value: "core", label: "Core", panelId: "plugin-results-core" },
  {
    value: "marketplace",
    label: marketplaceTitle,
    panelId: "plugin-results-marketplace",
  },
] as const;

const communityOrders = [
  {
    label: "",
    options: communitySorts.map(({ id, label }) => ({ value: id, label })),
  },
];

const browseOrders = [
  {
    label: "",
    options: [
      { value: "popularity", label: "Popularity" },
      { value: "alphabetical", label: "Alphabetical" },
    ],
  },
] as const;

const pluginOrders = [
  {
    label: "",
    options: [
      { value: "category", label: "By category" },
      { value: "alphabetical", label: "Alphabetical" },
    ],
  },
] as const;

const browseViews = [
  { value: "cards", label: "Cards", icon: <SquaresFourIcon size={18} /> },
  { value: "rows", label: "Rows", icon: <ListBulletsIcon size={18} /> },
] as const;

/** The names of the plugins that are on and can replace `section` of the
 * agents' base instructions in the chats they manage. Safe mode pauses the
 * external ones. */
export const sectionPlugins = (
  plugins: readonly PluginInfo[],
  section: string,
  externalPaused = false,
) =>
  plugins
    .filter(
      (plugin) =>
        plugin.enabled &&
        !(externalPaused && plugin.source === "external") &&
        plugin.manifest.host?.agentPromptSections?.some(
          (id) => replaceableSection(id)?.id === section,
        ),
    )
    .map((plugin) => plugin.manifest.name);

function comparePlugins(a: PluginInfo, b: PluginInfo) {
  return (
    Number(isRequiredPlugin(b)) - Number(isRequiredPlugin(a)) ||
    a.manifest.name.localeCompare(b.manifest.name)
  );
}

function groupPlugins(plugins: readonly PluginInfo[]) {
  const known = new Map<string, PluginInfo[]>(
    pluginCategoryDefinitions.map(({ id }) => [id, []]),
  );
  const other: PluginInfo[] = [];
  for (const plugin of plugins) {
    // Diagnostics are offered through agent requests in this panel.
    if (!listedPlugin(plugin)) continue;
    const group = known.get(plugin.manifest.discovery?.category ?? "");
    (group ?? other).push(plugin);
  }
  for (const entries of known.values()) entries.sort(comparePlugins);
  other.sort(comparePlugins);
  return [
    ...pluginCategoryDefinitions.flatMap(({ id, label }) => {
      const entries = known.get(id) ?? [];
      return entries.length ? [{ id, label, plugins: entries }] : [];
    }),
    ...(other.length ? [{ id: "other", label: "Other", plugins: other }] : []),
  ];
}

function PluginIcon({
  plugin,
  category = plugin.manifest.discovery?.category,
  size = 24,
}: {
  plugin: PluginInfo;
  category?: string;
  size?: number;
}) {
  const url =
    plugin.source === "bundled"
      ? bundledIcons.get(plugin.manifest.id)
      : undefined;
  const [failedUrl, setFailedUrl] = useState<string>();
  if (plugin.source === "external") {
    return (
      <span className={styles.pluginIcon}>
        <PluginListingIcon />
      </span>
    );
  }
  const branded = Boolean(url && url !== failedUrl);
  const categorized =
    !branded && pluginCategoryDefinitions.some(({ id }) => id === category);
  const FallbackIcon = categorized
    ? pluginCategoryIcon(category)
    : SquaresFourIcon;
  return (
    <span
      className={styles.pluginIcon}
      data-branded={branded || undefined}
      data-category={category}
      data-category-glyph={categorized || undefined}
      aria-hidden="true"
    >
      {url && url !== failedUrl ? (
        <img src={url} alt="" onError={() => setFailedUrl(url)} />
      ) : (
        <FallbackIcon size={size} />
      )}
    </span>
  );
}

const pluginShortcuts = [
  { label: "agents", category: "agents", icon: "buzz.agents" },
  { label: "tools", category: "agent-tools", icon: "buzz.bestie" },
  {
    label: "integrations",
    category: "developer-tools-and-integrations",
    icon: "buzz.github",
  },
];

function PluginIntro({
  core,
  categories,
  onBrowse,
}: {
  core: readonly PluginInfo[];
  categories: ReadonlySet<string>;
  onBrowse: (category: string) => void;
}) {
  const shortcuts = pluginShortcuts.filter(
    ({ category }) =>
      categories.has(category) ||
      core.some(
        (plugin) =>
          listedPlugin(plugin) &&
          plugin.manifest.discovery?.category === category,
      ),
  );
  return (
    <header className={styles.pluginIntro}>
      <p className="m-0 text-label text-secondary">Buzz Plugins</p>
      <h1 className={styles.pluginHeadline}>
        Make Buzz your own{shortcuts.length === 0 && "."}
        {shortcuts.length > 0 && (
          <span className={styles.pluginShortcuts}>
            {shortcuts.map(({ label, category, icon }, index) => {
              const plugin = core.find((item) => item.manifest.id === icon);
              return (
                <span key={category} className={styles.pluginPhrase}>
                  {index === 0 && "with "}
                  <button
                    type="button"
                    className={styles.pluginShortcut}
                    onClick={() => onBrowse(category)}
                  >
                    <span className={styles.pluginShortcutIcon}>
                      {plugin ? (
                        <PluginIcon plugin={plugin} category={category} />
                      ) : (
                        <PublisherCategoryIcon category={category} />
                      )}
                    </span>
                    {label}
                  </button>
                  {shortcuts.length > 1 && ","}
                </span>
              );
            })}
            <span className={styles.pluginPhrase}>and more.</span>
          </span>
        )}
      </h1>
    </header>
  );
}

const noAccessSubscription = () => () => {};
const noInstallRequest = () => undefined;
const noProviders: readonly RegisteredProvider[] = [];
const noDecisionProviders = () => noProviders;
const noSpeechChoices: readonly RegisteredSpeechProvider[] = [];
const noSpeechProviders = () => noSpeechChoices;
/** The plugin whose details a Manage plugins visit shows, for Back/Forward. */
const PLUGIN_DETAILS = "settings.pluginDetails";

function pluginActionLabel(plugin: PluginInfo, access: AdminAccessState) {
  if (plugin.enabled) return "Disable";
  if (restrictedPlugin(plugin) && access !== "allowed")
    return access === "checking" ? "Enable" : "Unavailable";
  return "Enable";
}

/** Narrow containers cover the catalog with details (Settings.module.css). */
function covered(element: Element | null) {
  return !!element && getComputedStyle(element).visibility === "hidden";
}

/** Whether any scrollport around `element` has scrolled past its start. */
function startHidden(element: Element) {
  const top = element.getBoundingClientRect().top;
  for (let port = scrollport(element); port; port = scrollport(port))
    if (top < port.getBoundingClientRect().top) return true;
  return false;
}

function PluginDetails({
  plugin,
  managed,
  failure,
  retryable,
  busy,
  plugins,
  onToggle,
  close,
  onClose,
  access,
  onCheckAccess,
  catalog,
  authorizeGit,
  reviewRequested,
  onReviewHandled,
  initialUpdateAvailable,
  updateChecks,
  holdReview,
  openUpdateSettings = false,
  inDialog = false,
  sections,
  openSection,
  store,
}: {
  store: StoreSession | undefined;
  plugin: PluginInfo;
  managed?: ReturnType<typeof managedBy>;
  failure: string | null;
  retryable: boolean;
  busy: boolean;
  plugins: PluginManager;
  onToggle(): void;
  close: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  access: AdminAccessState;
  catalog: Catalog;
  authorizeGit: Parameters<typeof PluginImport>[0]["authorizeGit"];
  onCheckAccess(): void;
  reviewRequested: boolean;
  onReviewHandled(): void;
  initialUpdateAvailable: boolean;
  updateChecks: PluginUpdateChecks;
  holdReview: (() => () => void) | undefined;
  openUpdateSettings?: boolean;
  inDialog?: boolean;
  sections: readonly SettingsSection[];
  openSection: ((section: string) => void) | undefined;
}) {
  const detailsId = useId();
  const accessId = inDialog ? `${detailsId}-access` : "plugin-detail-access";
  const metadataId = inDialog
    ? `${detailsId}-metadata`
    : "plugin-metadata-title";
  const detailBody = useRef<HTMLElement>(null);
  const accessReason = restrictedPlugin(plugin)
    ? accessMessage(plugin, access)
    : null;
  const [installedStatus, setInstalledStatus] =
    useState<HTMLSpanElement | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!inDialog) close.current?.focus({ preventScroll: true });
  }, [close, inDialog]);
  // READMEs ship with Buzz; never attach one to an external plugin.
  const readme =
    plugin.source === "bundled" && bundledReadmes.get(plugin.manifest.id);
  const otherTags = (plugin.manifest.discovery?.tags ?? []).filter(
    (tag) => tag.trim().toLowerCase() !== "essentials",
  );
  const screenshots =
    inDialog && plugin.source === "bundled"
      ? bundledPluginScreenshots(plugin.manifest.id)
      : [];
  const hasGallery = screenshots.length > 0;
  const metadata = (
    <section className={styles.pluginAsideSection} aria-labelledby={metadataId}>
      <h3 id={metadataId}>Details</h3>
      <table className={styles.pluginMetadata} aria-labelledby={metadataId}>
        <tbody>
          <tr>
            <th scope="row">Identifier</th>
            <td>
              <code>{plugin.manifest.id}</code>
            </td>
          </tr>
          <tr>
            <th scope="row">Plugin API</th>
            <td>{plugin.manifest.apiVersion}</td>
          </tr>
          {otherTags.length > 0 && (
            <tr>
              <th scope="row">Tags</th>
              <td>{otherTags.join(", ")}</td>
            </tr>
          )}
          {plugin.source === "external" && (
            <>
              <tr>
                <th scope="row">Revision</th>
                <td>
                  <code>{plugin.revision}</code>
                </td>
              </tr>
              <tr>
                <th scope="row">Signature</th>
                <td>{plugin.hasSignature ? "Signed" : "Unsigned"}</td>
              </tr>
              {plugin.publisher && (
                <tr>
                  <th scope="row">Publisher</th>
                  <td>
                    <code title={plugin.publisher}>{plugin.publisher}</code>
                  </td>
                </tr>
              )}
            </>
          )}
        </tbody>
      </table>
    </section>
  );
  return (
    <aside
      ref={detailBody}
      id={inDialog ? undefined : "plugin-details"}
      tabIndex={inDialog ? -1 : undefined}
      className={styles.pluginAside}
      aria-label={`${plugin.manifest.name} details`}
      onKeyDown={(event) => {
        if (
          inDialog ||
          event.defaultPrevented ||
          event.key !== "Escape" ||
          event.shiftKey
        )
          return;
        event.stopPropagation();
        onClose();
      }}
    >
      <div
        className={hasGallery ? styles.publisherProductHero : "contents"}
        data-media={hasGallery ? "" : undefined}
      >
        <div className={hasGallery ? "grid content-start gap-4" : "contents"}>
          <div className={styles.pluginAsideHeader}>
            <PluginDetailHeader
              name={plugin.manifest.name}
              icon={
                <PluginIcon
                  key={plugin.manifest.id}
                  plugin={plugin}
                  size={48}
                />
              }
              description={plugin.manifest.description}
              provenance={
                plugin.source === "bundled" ? (
                  <span className={styles.pluginInstallBadge}>
                    <CheckCircleIcon size={14} aria-hidden="true" />
                    Made by Buzz
                  </span>
                ) : (
                  plugin.publisher && (
                    <span className={styles.pluginProvenance}>
                      <span>{plugin.publisher}</span>
                    </span>
                  )
                )
              }
            />
            {!inDialog && (
              <IconButton
                ref={close}
                aria-label="Close plugin details"
                size="sm"
                icon={<SidebarRightIcon size={16} aria-hidden="true" />}
                onClick={onClose}
              />
            )}
          </div>
          {plugin.source === "external" && (
            <div className={styles.pluginBadges}>
              <span className={styles.pluginInstallBadge}>
                <CheckCircleIcon size={14} aria-hidden="true" />
                Installed
              </span>
              {managed && (
                <span className={styles.pluginInstallBadge}>
                  Managed by {managedLabel(managed)}
                </span>
              )}
              <span
                ref={setInstalledStatus}
                className={styles.pluginInstallBadge}
              />
            </div>
          )}
          <div className={styles.pluginStatus}>
            {plugin.enabled && accessReason && (
              <span className="text-caption text-muted">
                {access === "checking" ? "Checking…" : "Unavailable"}
              </span>
            )}
            <div className={styles.pluginPrimaryActions}>
              <div className={styles.pluginPrimaryAction}>
                {/* Channels is required and has no enable/disable control. */}
                {plugin.manifest.id === "buzz.channels" ? (
                  <Button variant="outline" size="sm" disabled>
                    Required
                  </Button>
                ) : (
                  <Tooltip
                    content={
                      access === "error"
                        ? "Could not check access. Try again."
                        : accessReason
                    }
                    {...(accessReason ? {} : { open: false })}
                    disableHoverablePopup
                  >
                    <Button
                      variant={
                        plugin.enabled
                          ? "subtle"
                          : accessReason
                            ? "outline"
                            : "prominent"
                      }
                      size="sm"
                      disabled={pluginToggleDisabled(plugin, access, busy)}
                      loading={
                        !plugin.enabled &&
                        restrictedPlugin(plugin) &&
                        access === "checking"
                      }
                      aria-describedby={accessReason ? accessId : undefined}
                      focusableWhenDisabled
                      ref={toggle}
                      onClick={onToggle}
                    >
                      {pluginActionLabel(plugin, access)}
                    </Button>
                  </Tooltip>
                )}
              </div>
              <PluginMenu
                plugin={plugin}
                plugins={plugins}
                busy={busy}
                openUpdateSettings={openUpdateSettings}
                onRemoved={onClose}
                store={store}
              />
            </div>
            <div ref={setActionTarget} className={styles.pluginExtraActions} />
            {accessReason && access === "error" && (
              <Button
                size="sm"
                onClick={() => {
                  onCheckAccess();
                  toggle.current?.focus();
                }}
              >
                Check access again
              </Button>
            )}

            {plugin.rollbackBlockedReason && (
              <span className="text-body-sm text-muted">
                {plugin.rollbackBlockedReason}
              </span>
            )}
          </div>
        </div>
        {hasGallery && (
          <MarketplaceMediaCarousel
            key={plugin.manifest.id}
            bundled
            listing={{
              name: plugin.manifest.name,
              demo: undefined,
              artwork: undefined,
              screenshots,
            }}
          />
        )}
      </div>
      {plugin.source === "external" && plugins.imports && managed && (
        <ManagedPluginUpdate
          plugins={plugins}
          catalog={catalog}
          busy={busy}
          source={managed.source}
          entry={managed.entry}
          holdReview={holdReview}
          returnFocus={() => close.current ?? detailBody.current}
          {...(authorizeGit ? { authorizeGit } : {})}
        />
      )}
      {plugin.source === "external" &&
        !managed &&
        plugin.updateSource &&
        "url" in plugin.updateSource && (
          <UrlPluginDetails source={plugin.updateSource} />
        )}
      {plugin.source === "external" &&
        plugins.imports &&
        !managed &&
        !(plugin.updateSource && "url" in plugin.updateSource) && (
          <PluginImport
            key={`${plugin.revision}:${JSON.stringify(plugin.updateSource)}`}
            initialUpdateAvailable={initialUpdateAvailable}
            actionTarget={actionTarget}
            updateChecks={updateChecks}
            reviewRequested={reviewRequested}
            onReviewHandled={onReviewHandled}
            holdReview={holdReview}
            statusTarget={installedStatus}
            returnFocus={() => close.current ?? detailBody.current}
            updateId={plugin.manifest.id}
            plugins={plugins}
            catalog={catalog}
            busy={busy}
            {...(authorizeGit ? { authorizeGit } : {})}
          />
        )}
      {sections.length > 0 && (
        // biome-ignore lint/a11y/useSemanticElements: This names links to Settings sections, not a fieldset of form controls.
        <p
          role="group"
          aria-label={`${plugin.manifest.name} settings`}
          className="m-0 text-body-sm text-secondary"
        >
          Settings:{" "}
          {sections.map((section, index) => (
            <Fragment key={section.id}>
              {index > 0 && ", "}
              <SettingsSectionLink section={section.id} open={openSection}>
                {section.label}
              </SettingsSectionLink>
            </Fragment>
          ))}
        </p>
      )}
      {accessReason && (
        <p id={accessId} className="sr-only">
          {access === "error"
            ? "Could not check access. Try again."
            : accessReason}
        </p>
      )}
      {(readme || inDialog) && (
        <section
          className={styles.pluginAsideSection}
          aria-label={readme ? `${plugin.manifest.name} README` : undefined}
        >
          <PluginReadme
            key={plugin.manifest.id}
            text={readme || ""}
            previewRem={inDialog ? 10 : 20}
            details={inDialog ? metadata : undefined}
          />
        </section>
      )}
      {!inDialog && metadata}
      {failure && (
        <div className={styles.pluginStatus}>
          <p className="m-0 error text-body-sm">{failure}</p>
          {retryable && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                if (plugins.retryPlugin(plugin.manifest.id))
                  (close.current ?? detailBody.current)?.focus({
                    preventScroll: true,
                  });
              }}
            >
              Retry
            </Button>
          )}
        </div>
      )}
    </aside>
  );
}

export function Settings({
  agents,
  decisions,
  speech,
  cards,
  pages,
  plugins,
  adminAccess,
  communities,
  identity,
  federatedIdentity,
  builderlabIdentity,
  appearance,
  shortcuts,
  shortcutBindings,
  notifications,
  updates,
  navigation,
  installRequests,
  onSection,
  onProvider,
  onPluginImportClosed,
  onPluginDetailsClosed,
  navigationPane = false,
  pluginsPage = false,
  activePluginTab = "installed",
  onPluginTabChange,
  onInstalledRoute,
  onMarketplaceRoute,
  onMarketplaceCategory,
  onMarketplaceClosed,
  onDeparturePending,
  onUnsavedChange,
}: {
  agents?: Agents | undefined;
  decisions?: DecisionsService | undefined;
  speech?: SpeechService | undefined;
  cards: SettingsCards;
  pages?: PagesReader;
  plugins: PluginManager;
  adminAccess?: AdminAccessReader;
  communities: Communities;
  identity?: Identity | undefined;
  federatedIdentity?: FederatedIdentity | undefined;
  /** The session as the Builderlab plugin's bundled installation, for its account reads. */
  builderlabIdentity?: FederatedIdentity | undefined;
  appearance: Appearance;
  shortcuts: ShortcutsService;
  shortcutBindings: ShortcutBindings;
  notifications: NotificationsService;
  updates: Updates;
  navigation?:
    | import("../features/navigation/service").PageNavigation
    | undefined;
  installRequests?: PluginInstallRequests | undefined;
  onSection?: (section: string) => void;
  onProvider?: ((provider?: string) => void) | undefined;
  onPluginImportClosed?: (() => void) | undefined;
  onPluginDetailsClosed?: (() => void) | undefined;
  navigationPane?: boolean;
  pluginsPage?: boolean;
  activePluginTab?: PluginPageTab;
  onPluginTabChange?: (tab: PluginPageTab) => void;
  onInstalledRoute?: (pluginId?: string) => void;
  onMarketplaceRoute?: (slug: string | null, source?: UrlPluginSource) => void;
  onMarketplaceCategory?: (category: string | null) => void;
  onMarketplaceClosed?: () => void;
  onDeparturePending?: (pending: boolean) => void;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  useEffect(() => cards.retainVisibility(), [cards]);
  useEffect(() => adminAccess?.ensure(), [adminAccess]);
  const installRequest = useSyncExternalStore(
    installRequests?.subscribe ?? noAccessSubscription,
    installRequests?.snapshot ?? noInstallRequest,
  );
  const linkedPlugin =
    navigation?.target.kind === "settings"
      ? navigation.target.pluginImport
      : undefined;
  const settingsMounted = useRef(false);
  useEffect(() => {
    settingsMounted.current = true;
    return () => {
      settingsMounted.current = false;
      queueMicrotask(() => {
        const waiting = installRequests?.snapshot();
        if (!settingsMounted.current && waiting)
          installRequests?.end(waiting.id);
      });
    };
  }, [installRequests]);
  const membershipAccess = useSyncExternalStore(
    adminAccess?.subscribe ?? noAccessSubscription,
    () => adminAccess?.status("buzz.moderation") ?? "unavailable",
  );
  const moderationAccess = useSyncExternalStore(
    adminAccess?.subscribe ?? noAccessSubscription,
    () => adminAccess?.status("buzz.relay-staff") ?? "unavailable",
  );
  const pluginAccess = (plugin: PluginInfo) =>
    plugin.manifest.id === "buzz.moderation"
      ? membershipAccess
      : moderationAccess;
  useEffect(() => communities.retainPresentation(), [communities]);
  const contributed = useSyncExternalStore(cards.subscribe, cards.snapshot);
  const decisionProviders = useSyncExternalStore(
    decisions?.subscribe ?? noAccessSubscription,
    decisions?.providers ?? noDecisionProviders,
  );
  const speechProviders = useSyncExternalStore(
    speech?.subscribe ?? noAccessSubscription,
    speech?.providers ?? noSpeechProviders,
  );
  const identityCards = contributed.filter((card) => card.identityRow);
  const client = useSyncExternalStore(
    communities.subscribe,
    communities.snapshot,
  );
  const selectedCommunity = client.memberships.find(
    (membership) => membership.id === client.selected,
  );
  // Local removal drops the saved membership before session disposal/purge
  // settles. Retain only this action's context so its modal can finish.
  const [departure, setDeparture] = useState<{
    community: Membership;
    viewer: string | undefined;
  } | null>(null);
  const departureCommunity =
    departure?.viewer === client.viewer
      ? (departure?.community ?? selectedCommunity)
      : selectedCommunity;
  const { groups, sections, defaultSection } = useMemo(
    () => settingsSections(contributed, departureCommunity),
    [contributed, departureCommunity],
  );
  const [selected, setSelected] = useState(
    pluginsPage ? "plugins" : defaultSection,
  );
  // Sections are built on first visit rather than with every Settings open,
  // then kept mounted like the rest so switching back preserves local state.
  const [visited, setVisited] = useState<ReadonlySet<string>>(
    () => new Set([pluginsPage ? "plugins" : defaultSection]),
  );
  if (!visited.has(selected)) setVisited(new Set([...visited, selected]));
  // Sections share one scrollport, so each would open at the last one's
  // offset. Side by side, keep each section's place while Settings is open, and
  // start one not yet shown at its start. Stacked navigation scrolls with the
  // content, and the sidebar starts sections there (Dialog).
  const detailElement = useRef<HTMLDivElement>(null);
  const sectionPlaces = useRef(new Map<string, number>());
  const placedSection = useRef(selected);
  // The section a switch made from inside the content opened (effect below).
  const contentFocus = useRef<string>(undefined);
  useLayoutEffect(() => {
    const content = detailElement.current;
    // Standalone Settings scrolls its own detail; App mounts only the pane.
    if (!navigationPane || !content) return;
    // The layout can change at any time; stacked, the port leads with the nav.
    const stacked = (port: Element) => !!port.querySelector(":scope > nav");
    // Side by side, the plugin catalog scrolls in the detail instead, which the
    // pane holds to the port's height (Settings.module.css).
    const detailScrolls = selected === "plugins";
    // A restore waits for content that renders late, until the user scrolls.
    // A link starts its section at the top (contentFocus, below).
    const shown = placedSection.current;
    placedSection.current = selected;
    let pending =
      shown === selected || contentFocus.current === selected
        ? undefined
        : sectionPlaces.current.get(selected);
    const restore = () => {
      const port = scrollport(content);
      if (port && !stacked(port))
        (detailScrolls ? content : port).scrollTop = pending ?? 0;
    };
    if (shown !== selected) restore();
    const keep = ({ target }: Event) => {
      if (!(target instanceof Node) || !target.contains(content)) return;
      const port = scrollport(content);
      if (!port) return;
      const side = !stacked(port);
      const at = side && detailScrolls ? content : port;
      if (target !== at) return;
      // A clamped restore rests at the bottom edge, where the only way out is
      // up, so the user's first scroll there clears it.
      const clamped = at.scrollTop >= at.scrollHeight - at.clientHeight - 1;
      if (side && pending !== undefined && at.scrollTop < pending && clamped)
        return;
      pending = undefined;
      if (side) sectionPlaces.current.set(selected, at.scrollTop);
    };
    const grown = new ResizeObserver(() => pending !== undefined && restore());
    grown.observe(content);
    // The held detail keeps its size while the catalog grows inside it.
    if (detailScrolls && pluginSection.current)
      grown.observe(pluginSection.current);
    document.addEventListener("scroll", keep, { capture: true, passive: true });
    return () => {
      grown.disconnect();
      document.removeEventListener("scroll", keep, { capture: true });
    };
  }, [selected, navigationPane]);
  // A switch made from inside the content hides or removes the control that
  // made it, so focus moves into the section it opened. This effect must stay
  // after the scroll-place one, so a link starts its section at the top.
  useLayoutEffect(() => {
    if (selected !== contentFocus.current) return;
    contentFocus.current = undefined;
    const target =
      selected === "plugins"
        ? pluginSection.current
        : document.getElementById(
            navigationPane ? "settings-content" : "main-content",
          );
    target?.focus({ preventScroll: true });
    // Stacked navigation shares one scrollport with the content, which keeps
    // the previous section's offset; start the new one where the sidebar does.
    if (target && startHidden(target))
      target.scrollIntoView({ block: "start" });
  }, [selected, navigationPane]);
  const openSection =
    onSection &&
    ((id: string) => {
      contentFocus.current = id;
      onSection(id);
    });
  useEffect(() => {
    if (
      departure &&
      (selected !== "leave-community" ||
        departure.viewer !== client.viewer ||
        (client.selected !== null &&
          client.selected !== departure.community.id))
    )
      setDeparture(null);
  }, [client.selected, client.viewer, departure, selected]);
  const requestedSection =
    navigation?.target.kind === "settings"
      ? (navigation.target.section ?? defaultSection)
      : undefined;
  // A visit naming a part lands on it as its section mounts. That wins over
  // any scroll place Settings restores for the section, so a restore must
  // skip such a visit.
  const landing =
    navigation?.target.kind === "settings" && navigation.target.part
      ? navigation.entryId
      : undefined;
  useEffect(() => {
    if (
      requestedSection &&
      sections.some((section) => section.id === requestedSection)
    )
      setSelected(requestedSection);
    else if (!sections.some((section) => section.id === selected)) {
      setSelected(defaultSection);
      if (requestedSection === selected) onSection?.(defaultSection);
    }
  }, [defaultSection, onSection, requestedSection, selected, sections]);
  useEffect(() => {
    if (requestedSection === selected)
      navigation?.complete({ status: "opened" });
  }, [navigation, requestedSection, selected]);
  const { configuration, activation, busy, error, refreshError } =
    useSyncExternalStore(plugins.subscribe, plugins.snapshot);
  const ready = configuration.status === "ready" ? configuration : undefined;
  const catalog = ready?.catalog;
  const externalPluginsPaused = ready?.externalPluginsPaused;
  const managed = ready?.managed;
  const pendingCount = pendingManaged(managed).length;
  // Opening Settings after a failed first policy fetch retries once on open,
  // even while the Plugins section is lazily unmounted, so the recommended
  // count on Manage plugins updates without waiting for the native retry.
  const retriedManaged = useRef(false);
  const managedUnavailable =
    !!catalog && !!plugins.imports && managed?.status === "unavailable";
  useEffect(() => {
    if (!managedUnavailable || busy || retriedManaged.current) return;
    retriedManaged.current = true;
    void plugins.refreshManaged();
  }, [managedUnavailable, busy, plugins]);
  const focusedToggle = useRef<
    | {
        plugin: PluginInfo;
        button: HTMLElement;
      }
    | undefined
  >(undefined);
  const [activationAttempt, setActivationAttempt] = useState<{
    id: string;
    revision: string;
  }>();
  const attemptedPlugin = catalog?.plugins.find(
    (plugin) =>
      plugin.manifest.id === activationAttempt?.id &&
      plugin.revision === activationAttempt?.revision &&
      plugin.enabled,
  );
  const attemptedRunning =
    attemptedPlugin && activation[attemptedPlugin.manifest.id];
  const activationFailure =
    attemptedRunning?.revision === activationAttempt?.revision
      ? attemptedRunning?.error
      : null;
  // Keep a toggled row in place until the next tab selection.
  const [tabPlacements, setTabPlacements] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const togglePlugin = (plugin: PluginInfo) => {
    if (
      busy ||
      (!plugin.enabled &&
        restrictedPlugin(plugin) &&
        adminAccess?.status(plugin.manifest.id) !== "allowed")
    )
      return;
    if (
      pluginsPage &&
      plugin.source === "bundled" &&
      !isRequiredPlugin(plugin)
    ) {
      const id = plugin.manifest.id;
      setTabPlacements((prior) =>
        prior.has(id) ? prior : new Map(prior).set(id, plugin.enabled),
      );
    }
    setActivationAttempt(
      plugin.enabled
        ? undefined
        : { id: plugin.manifest.id, revision: plugin.revision },
    );
    void plugins.change(
      plugin.enabled ? "disable" : "enable",
      plugin.manifest.id,
    );
  };
  const publisherSlug = marketplaceSlug(navigation?.target);
  const publisherCategory = pluginsPage
    ? marketplaceCategory(navigation?.target)
    : undefined;
  const communitySlug = communityMarketplaceSlug(navigation?.target);
  const marketplaceVisit = publisherSlug !== undefined || !!communitySlug;
  const [localPluginFilter, setLocalPluginFilter] = useState<
    (typeof pluginTabs)[number]["value"]
  >(marketplaceVisit ? "marketplace" : "installed");
  const pluginFilter = pluginsPage ? activePluginTab : localPluginFilter;
  const exploringPlugins = pluginsPage && activePluginTab !== "installed";
  const browseActive = pluginFilter === "all" || pluginFilter === "marketplace";
  // biome-ignore lint/correctness/useExhaustiveDependencies: Plugin placement resets when the visible list changes.
  useLayoutEffect(() => {
    setTabPlacements((placements) =>
      placements.size ? new Map() : placements,
    );
  }, [pluginFilter]);
  useLayoutEffect(() => {
    if (!pluginsPage && marketplaceVisit) setLocalPluginFilter("marketplace");
  }, [pluginsPage, marketplaceVisit]);
  useLayoutEffect(() => {
    const toggle = focusedToggle.current;
    if (!toggle || busy) return;
    focusedToggle.current = undefined;
    const changed = catalog?.plugins.find(
      ({ manifest }) => manifest.id === toggle.plugin.manifest.id,
    );
    if (
      selected === "plugins" &&
      changed &&
      changed.enabled !== toggle.plugin.enabled &&
      document.activeElement === toggle.button
    )
      document.getElementById(`plugin-results-${pluginFilter}-tab`)?.focus();
  }, [busy, catalog, pluginFilter, selected]);
  const [pluginQuery, setPluginQuery] = useState("");
  const [marketplaceQuery, setMarketplaceQuery] = useState("");
  const [browseOrder, setBrowseOrder] = useState<"popularity" | "alphabetical">(
    "popularity",
  );
  const [browseView, setBrowseView] = useState<"cards" | "rows">("cards");
  const [expandedShelf, setExpandedShelf] = useState<string>();
  const [coreOrder, setCoreOrder] = useState<"category" | "alphabetical">(
    "category",
  );
  const coreView = pluginsPage && pluginFilter === "core";
  const [installedOrder, setInstalledOrder] = useState<
    "category" | "alphabetical"
  >("alphabetical");
  const installedView = pluginsPage && pluginFilter === "installed";
  const marketplaceView = pluginsPage && pluginFilter === "marketplace";
  const communityView = pluginsPage && pluginFilter === "community";
  const [communityQuery, setCommunityQuery] = useState("");
  const [communityOrder, setCommunityOrder] =
    useState<CommunitySort>("updated");
  const openMarketplace = () => onPluginTabChange?.("marketplace");
  const pluginOrder = coreView ? coreOrder : installedOrder;
  const alphabetical =
    (coreView || installedView) && pluginOrder === "alphabetical";
  const intro = communityView
    ? {
        title: "Community plugins",
        description:
          "Explore plugins shared in this community and published in public repositories.",
      }
    : publisherCategory
      ? {
          title: pluginCategoryLabel(publisherCategory),
          description:
            pluginCategoryDefinitions.find(({ id }) => id === publisherCategory)
              ?.description ?? "Explore more plugins for Buzz.",
        }
      : coreView
        ? {
            title: "Core",
            description: "Explore the plugins that come with Buzz.",
          }
        : installedView
          ? {
              title: "Installed",
              description: "Manage your plugins and check for updates.",
            }
          : marketplaceView
            ? {
                title: marketplaceTitle,
                description: "Discover plugins built by the Buzz community.",
              }
            : undefined;
  const pluginSearch = useRef<HTMLElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  useLayoutEffect(() => {
    if (searchOpen) pluginSearch.current?.focus();
  }, [searchOpen]);
  const currentPluginQuery = communityView
    ? communityQuery
    : browseActive
      ? marketplaceQuery
      : pluginQuery;
  const searchExpanded = searchOpen || currentPluginQuery.length > 0;
  const pluginSearchField = (
    <SearchField
      inputRef={pluginSearch}
      onFocus={() => {
        if (pluginsPage) setSearchOpen(true);
      }}
      onBlur={() => setSearchOpen(false)}
      onKeyDown={(event) => {
        if (
          !pluginsPage ||
          event.key !== "Escape" ||
          currentPluginQuery ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        setSearchOpen(false);
        requestAnimationFrame(() => searchTrigger.current?.focus());
      }}
      label="Search plugins"
      placeholder="Search plugins…"
      value={currentPluginQuery}
      onValueChange={(value) => {
        setExpandedShelf(undefined);
        if (communityView) setCommunityQuery(value);
        else if (browseActive) setMarketplaceQuery(value);
        else setPluginQuery(value);
      }}
    />
  );
  const browseLayoutControl = (
    <Tabs
      variant="segmented-icons"
      size="md"
      label="Plugin layout"
      items={browseViews}
      value={browseView}
      onValueChange={setBrowseView}
    />
  );
  const showPluginBack =
    !!publisherCategory || coreView || marketplaceView || communityView;
  const pluginSortControl = (
    <Select
      label={coreView ? "Core order" : "Installed order"}
      variant="compact"
      appearance="subtle"
      size="md"
      align={coreView ? "end" : "center"}
      value={pluginOrder}
      groups={pluginOrders}
      onValueChange={(value) => {
        if (value === "category" || value === "alphabetical")
          (coreView ? setCoreOrder : setInstalledOrder)(value);
      }}
    />
  );
  const communitySortControl = (
    <Select
      label="Community order"
      variant="compact"
      appearance="subtle"
      size="md"
      align="end"
      value={communityOrder}
      groups={communityOrders}
      onValueChange={(value) => {
        const order = communitySorts.find(({ id }) => id === value);
        if (order) setCommunityOrder(order.id);
      }}
    />
  );
  const browseSortControl = (
    <Select
      label="Explore order"
      variant="compact"
      appearance="subtle"
      size="md"
      align="end"
      value={browseOrder}
      groups={browseOrders}
      onValueChange={(value) => {
        if (value === "popularity" || value === "alphabetical") {
          setBrowseOrder(value);
        }
      }}
    />
  );
  const pluginFiltersActive = currentPluginQuery.trim() !== "";
  const focusedShelf =
    marketplaceView && !pluginFiltersActive ? "publisher" : expandedShelf;
  const inShelf = (id: string) => !focusedShelf || focusedShelf === id;
  const previewRows =
    pluginsPage &&
    activePluginTab === "all" &&
    browseView === "rows" &&
    !focusedShelf &&
    !pluginFiltersActive &&
    !publisherCategory;
  const expandShelf = (id: string) =>
    !focusedShelf &&
    !pluginFiltersActive &&
    !publisherCategory &&
    (browseView === "cards" || previewRows)
      ? () => setExpandedShelf(id)
      : undefined;
  const showBrowseRows = !pluginsPage || pluginFiltersActive;
  const reducedMotion = useReducedMotion();
  const listMotion = {
    layout: reducedMotion ? (false as const) : ("position" as const),
    initial: reducedMotion ? (false as const) : { opacity: 0, y: 8 },
    animate: { opacity: 1, y: 0 },
    ...(reducedMotion ? {} : { exit: { opacity: 0 } }),
    transition: {
      duration: reducedMotion ? 0 : 0.16,
      layout: { type: "spring" as const, stiffness: 420, damping: 38 },
    },
  };
  const layoutMotion = {
    layout: listMotion.layout,
    transition: listMotion.transition,
  };
  const pluginsVisited = visited.has("plugins");
  const pluginInventory = useMemo(() => {
    const installed: PluginInfo[] = [];
    const bundled: PluginInfo[] = [];
    const discoverable: PluginInfo[] = [];
    const core: PluginInfo[] = [];
    for (const plugin of catalog?.plugins ?? []) {
      const inInstalledTab =
        (pluginsPage ? tabPlacements.get(plugin.manifest.id) : undefined) ??
        (plugin.enabled ||
          plugin.source === "external" ||
          isRequiredPlugin(plugin));
      (inInstalledTab ? installed : bundled).push(plugin);
      if (plugin.source === "bundled") {
        core.push(plugin);
        if (!isRequiredPlugin(plugin)) discoverable.push(plugin);
      }
    }
    return { installed, bundled, discoverable, core };
  }, [catalog?.plugins, pluginsPage, tabPlacements]);
  const pluginGroups = useMemo(() => {
    if (
      !pluginsVisited ||
      pluginFilter === "community" ||
      (browseActive &&
        (!showBrowseRows || (pluginsPage && pluginFilter === "marketplace")))
    )
      return [];
    const query = currentPluginQuery.trim().toLowerCase();
    const searchingCore =
      pluginsPage && (pluginFilter === "all" || pluginFilter === "core");
    const matches = (
      searchingCore
        ? pluginInventory.core
        : browseActive
          ? pluginInventory.bundled
          : pluginInventory.installed
    ).filter(({ manifest }) =>
      [
        manifest.name,
        manifest.id,
        manifest.description,
        ...(searchingCore
          ? [
              "Core",
              "Bundled",
              pluginCategoryLabel(manifest.discovery?.category ?? "other"),
            ]
          : []),
        ...(manifest.discovery?.tags ?? []),
      ].some((value) => value?.toLowerCase().includes(query)),
    );
    if (pluginsPage && pluginFilter === "all") {
      const plugins = matches.filter(listedPlugin).sort(comparePlugins);
      return plugins.length ? [{ id: "core", label: "Core", plugins }] : [];
    }
    if (alphabetical) {
      const plugins = matches.filter(listedPlugin).sort((a, b) =>
        a.manifest.name.localeCompare(b.manifest.name, undefined, {
          sensitivity: "base",
          numeric: true,
        }),
      );
      return plugins.length ? [{ id: pluginFilter, label: "", plugins }] : [];
    }
    return groupPlugins(matches);
  }, [
    pluginsVisited,
    pluginsPage,
    alphabetical,
    pluginInventory,
    pluginFilter,
    browseActive,
    showBrowseRows,
    currentPluginQuery,
  ]);
  const [selectedPluginId, setSelectedPluginId] = useState<string>();
  const shownPluginId = useRef(selectedPluginId);
  shownPluginId.current = selectedPluginId;
  const addressedPlugin = useRef(false);
  // Set while Settings dismisses its own visit: the visit it lands on keeps
  // what is shown rather than what it last showed.
  const closingVisit = useRef(false);
  // Open in Buzz and a finished install can call back after the visit changed.
  const currentNavigation = useRef(navigation);
  useLayoutEffect(() => {
    currentNavigation.current = navigation;
  }, [navigation]);
  const requestedPluginId =
    navigation?.target.kind === "settings"
      ? navigation.target.pluginId
      : undefined;
  useEffect(() => {
    if (
      selected !== "plugins" ||
      requestedSection !== "plugins" ||
      !navigation?.entryId
    )
      return;
    const leftAddressed = addressedPlugin.current;
    const closed = closingVisit.current;
    addressedPlugin.current = !!requestedPluginId;
    closingVisit.current = false;
    if (requestedPluginId) setSelectedPluginId(requestedPluginId);
    else if (navigation.traversal && !closed) {
      const shown = navigation.position(PLUGIN_DETAILS);
      setSelectedPluginId(typeof shown === "string" ? shown : undefined);
    } else {
      // A visit records what it starts with; addressed details don't carry over.
      const shown = leftAddressed ? undefined : shownPluginId.current;
      setSelectedPluginId(shown);
      navigation.savePosition(PLUGIN_DETAILS, shown ?? null);
    }
  }, [requestedPluginId, requestedSection, navigation, selected]);
  const [pluginProduct, setPluginProduct] = useState<string>();
  const [checkout, setCheckout] = useState<UrlPluginSource>();
  const [productHost, setProductHost] = useState<HTMLDivElement | null>(null);
  const productContent = useRef<HTMLDivElement>(null);
  const productOpener = useRef<HTMLElement | null>(null);
  const routedPublisherOpener = useRef<
    | {
        slug: string;
        element: HTMLElement;
      }
    | undefined
  >(undefined);
  const returningToProduct = useRef(false);
  const [communityReviewOpen, setCommunityReviewOpen] = useState(false);
  const urlLink =
    linkedPlugin && "url" in linkedPlugin ? linkedPlugin : undefined;
  const showExploreShelves =
    pluginsPage && browseActive && !pluginFiltersActive && !publisherCategory;
  const marketplacePreview =
    showExploreShelves && activePluginTab === "all" && !focusedShelf;
  const showRecommendationMetadata =
    browseActive &&
    managed?.status === "ready" &&
    managed.plugins.some(
      (entry) => "url" in entry && offeredManaged(entry, managed.source),
    );
  const publisherCatalog = usePublisherCatalog(
    publisherCatalogEnabled &&
      selected === "plugins" &&
      (showRecommendationMetadata ||
        (browseActive && !!onMarketplaceRoute) ||
        !!urlLink ||
        !!pluginProduct?.match(/^(?:publisher|recommended):/)),
  );
  // A storefront listing can describe this link only if it refers to the exact release.
  const linkedListing =
    urlLink &&
    publisherCatalog.listings?.find(
      ({ artifact }) =>
        artifact.id === urlLink.id &&
        artifact.url === urlLink.url &&
        artifact.sha256 === urlLink.sha256,
    );
  const waitingForLinkedListing =
    pluginsPage &&
    !!urlLink &&
    publisherCatalogEnabled &&
    !publisherCatalog.unavailable &&
    !publisherCatalog.listings;
  const matchingRecommendations = searchManagedPlugins(
    plugins.imports && browseActive ? managed : undefined,
    publisherCatalog.listings,
    marketplaceQuery,
  );
  const [communityCatalog, setCommunityCatalog] = useState<MarketplaceSnapshot>(
    {
      state: null,
      community: [],
    },
  );
  const communityDetailOpen = pluginProduct?.startsWith("community:");
  const openPluginProduct = useCallback(
    (key: string, trigger?: HTMLElement) => {
      returningToProduct.current = false;
      const element = trigger ?? document.activeElement;
      if (
        element instanceof HTMLElement &&
        element !== document.body &&
        !element.closest('[aria-modal="true"]')
      )
        productOpener.current = element;
      setCheckout(undefined);
      setPluginProduct(key);
    },
    [],
  );
  const imports = plugins.imports;
  const updateChecks = useMemo(
    () => sharedPluginUpdateChecks(imports),
    [imports],
  );
  const updateSnapshot = useSyncExternalStore(
    updateChecks.subscribe,
    updateChecks.snapshot,
  );
  const installedIds = new Set(
    catalog?.plugins.map(({ manifest }) => manifest.id),
  );
  const featuredRecommendations =
    plugins.imports && managed?.status === "ready"
      ? managed.plugins.filter(
          (entry) =>
            offeredManaged(entry, managed.source) ||
            (entry.install !== "manual" && installedIds.has(entry.id)),
        )
      : [];
  const matchingCards =
    pluginsPage &&
    browseActive &&
    pluginFiltersActive &&
    !publisherCategory &&
    browseView === "cards";
  const featuredCards =
    showExploreShelves || matchingCards
      ? (matchingCards ? matchingRecommendations : featuredRecommendations).map(
          (entry) => {
            const listing = managedPluginListing(
              entry,
              publisherCatalog.listings,
            );
            return {
              id: entry.id,
              featured: true,
              product: `recommended:${entry.id}`,
              name: listing?.name ?? entry.id,
              description: listing?.tagline || listing?.description,
              listing,
              installed: installedIds.has(entry.id),
              icon: <PluginListingIcon />,
            };
          },
        )
      : [];
  const installCounts = usePublisherInstallCounts(
    publisherCatalogEnabled &&
      selected === "plugins" &&
      !!onMarketplaceRoute &&
      !publisherSlug &&
      (browseActive || (pluginsPage && activePluginTab === "installed")),
    browseOrder,
  );
  const pluginMetadata = (plugin: PluginInfo) => {
    const category = pluginCategoryLabel(
      plugin.manifest.discovery?.category || "other",
    );
    if (plugin.source === "bundled") return [category, "Bundled", "By Buzz"];
    const manager = managedLabel(managedBy(managed, plugin.manifest.id));
    const installs = formatInstallCount(installCounts?.get(plugin.manifest.id));
    return [
      category,
      ...(installs ? [installs] : []),
      ...(plugin.publisher ? [`By ${plugin.publisher}`] : []),
      ...(manager ? [`Managed by ${manager}`] : []),
    ];
  };
  const pluginCard = (plugin: PluginInfo) => ({
    product: `installed:${plugin.manifest.id}`,
    metadata: pluginMetadata(plugin),
    name: plugin.manifest.name,
    description: plugin.manifest.description,
    installed: plugin.enabled,
    artwork:
      plugin.source === "bundled"
        ? bundledPluginScreenshots(plugin.manifest.id)[0]?.url
        : undefined,
    showFallbackBadge: plugin.source === "bundled",
    icon: <PluginIcon plugin={plugin} />,
  });
  const resultCard = (plugin: PluginInfo) => ({
    ...pluginCard(plugin),
    label: `View ${plugin.manifest.name} ${installedView ? "details" : "overview"}`,
  });
  const categoryCore = publisherCategory
    ? groupPlugins(pluginInventory.core)
        .find((group) => group.id === publisherCategory)
        ?.plugins.map((plugin) => ({
          ...pluginCard(plugin),
          id: plugin.manifest.id,
          label:
            browseView === "rows"
              ? `View ${plugin.manifest.name} listing`
              : `View ${plugin.manifest.name} overview`,
        }))
    : undefined;
  const bundledCards =
    showExploreShelves && activePluginTab === "all" && !focusedShelf
      ? groupPlugins(pluginInventory.discoverable).flatMap(({ plugins }) =>
          plugins.map(pluginCard),
        )
      : [];
  const installedUpdateCards =
    pluginsPage && activePluginTab === "installed" && !pluginFiltersActive
      ? pluginInventory.installed
          .filter((plugin) => {
            if (!listedPlugin(plugin)) return false;
            const policy = managedBy(managed, plugin.manifest.id);
            return policy
              ? policy.entry.state === "outdated"
              : !!imports && pluginUpdateAvailable(updateSnapshot, plugin);
          })
          .sort(comparePlugins)
          .map((plugin) => ({
            ...pluginCard(plugin),
            installed: true,
            updateAvailable: true,
          }))
      : [];
  const renderCommunityGroup: RenderMarketplaceGroup = (
    title,
    listings,
    rows,
  ) => {
    if (
      !communityView &&
      pluginFiltersActive &&
      !listings.length &&
      (pluginGroups.length > 0 ||
        matchingRecommendations.length > 0 ||
        (showPublisherCatalog &&
          publisherCatalog.listings?.some(
            publisherSearchMatcher(marketplaceQuery),
          )))
    )
      return null;
    const preview = marketplacePreview && browseView === "cards";
    return (
      <section
        aria-label={title}
        className={
          marketplacePreview
            ? shelfStyles.section
            : "flex min-w-0 flex-col gap-3"
        }
        data-preview={preview || undefined}
      >
        {title &&
          (communityView ? (
            <InlineHeader title={title} level={3} />
          ) : (
            <PluginShelfHeading
              title={title}
              count={listings.length}
              onShowMore={
                marketplacePreview
                  ? () => onPluginTabChange?.("community")
                  : undefined
              }
            />
          ))}
        {!listings.length ? (
          <p role="status">
            {pluginFiltersActive
              ? "No plugins match."
              : "Nothing is listed yet."}
          </p>
        ) : browseView === "cards" ? (
          <PluginCards
            cards={(preview
              ? listings.slice(0, pluginCardPreviewSize)
              : listings
            ).map((item) => ({
              product: `community:${item.slug}`,
              name: item.name,
              label: `Details for ${item.name}`,
              titleAccessory: (
                <>
                  {item.verified}
                  {pluginFiltersActive && <Badge>Community Marketplace</Badge>}
                </>
              ),
              description: item.tagline,
              artwork: item.artwork,
              installed: installedIds.has(item.id),
              icon: <PluginListingIcon />,
            }))}
            onOpen={openPluginProduct}
          />
        ) : (
          rows(previewRows ? pluginPreviewSize : undefined)
        )}
      </section>
    );
  };
  const exploreShelves = () => (
    <>
      {!showPublisherCatalog &&
        inShelf("publisher") &&
        featuredCards.length > 0 && (
          <PluginShelf
            rows={browseView === "rows"}
            onShowMore={marketplacePreview ? openMarketplace : undefined}
            hideHeading={marketplaceView}
            title={marketplaceTitle}
            cards={featuredCards}
            installCounts={installCounts}
            onOpen={openPluginProduct}
          />
        )}
      {bundledCards.length > 0 && (
        <PluginShelf
          title="Core"
          titleClassName={shelfStyles.coreTitle}
          rows={browseView === "rows"}
          onShowMore={() => onPluginTabChange?.("core")}
          cards={bundledCards}
          onOpen={openPluginProduct}
        />
      )}
    </>
  );
  const showPublisherCatalog =
    selected === "plugins" && publisherCatalogEnabled && !!onMarketplaceRoute;
  const addressedProduct = !pluginsPage
    ? undefined
    : publisherSlug || linkedListing
      ? `publisher:${publisherSlug || linkedListing?.slug}`
      : communitySlug
        ? `community:${communitySlug}`
        : requestedPluginId
          ? `installed:${requestedPluginId}`
          : undefined;
  const previousAddressedProduct = useRef<string | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new visit can reopen the same product.
  useLayoutEffect(() => {
    const previous = previousAddressedProduct.current;
    previousAddressedProduct.current = addressedProduct;
    if (addressedProduct) {
      const opener = routedPublisherOpener.current;
      routedPublisherOpener.current = undefined;
      openPluginProduct(
        addressedProduct,
        opener && addressedProduct === `publisher:${opener.slug}`
          ? opener.element
          : undefined,
      );
    } else if (previous) {
      setPluginProduct((current) =>
        current === previous ? undefined : current,
      );
      setCheckout(undefined);
    }
  }, [addressedProduct, navigation?.entryId, openPluginProduct]);
  const closePluginProduct = () => {
    setCheckout(undefined);
    setPluginProduct(undefined);
    setReviewPluginId(undefined);
    if (pluginProduct === addressedProduct) {
      if (requestedPluginId) onPluginDetailsClosed?.();
      else onMarketplaceClosed?.();
    }
  };
  const showPluginDetails = (id: string | undefined) => {
    if (pluginsPage && id) {
      openPluginProduct(`installed:${id}`);
      if (pluginTrigger.current) productOpener.current = pluginTrigger.current;
      return;
    }
    setSelectedPluginId(id);
    currentNavigation.current?.savePosition(PLUGIN_DETAILS, id ?? null);
  };
  const [reviewPluginId, setReviewPluginId] = useState<string>();
  const [pluginImportActions, setPluginImportActions] =
    useState<HTMLSpanElement | null>(null);
  const pluginTrigger = useRef<HTMLButtonElement>(null);
  const restorePluginFocus = useRef(false);
  const pluginSection = useRef<HTMLElement>(null);
  const pluginTabControl = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each tab and category starts with its own sections.
  useLayoutEffect(() => {
    setExpandedShelf(undefined);
  }, [activePluginTab, publisherCategory, pluginsPage]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset scroll and focus when opening another plugin destination.
  useLayoutEffect(() => {
    if (!pluginsPage) return;
    if (detailElement.current) detailElement.current.scrollTop = 0;
    if (!pluginTabControl.current?.contains(document.activeElement))
      pluginSection.current?.focus({ preventScroll: true });
  }, [pluginsPage, activePluginTab, publisherCategory, expandedShelf]);
  const layout = useRef<HTMLDivElement>(null);
  const setPluginLayout = useCallback(
    (element: HTMLDivElement | null) => {
      layout.current = element;
      if (pluginsPage) setProductHost(element);
    },
    [pluginsPage],
  );
  const detailsClose = useRef<HTMLButtonElement>(null);
  const detailFocusTarget = () => detailsClose.current;
  // Opening or closing details can resize the catalog column and reflow rows
  // above the chosen one. Browser scroll anchoring does not reliably hold it
  // (it can jump on close), so keep the chosen row where the user saw it.
  const heldPluginRow = useRef<{ row: Element; top: number }>(undefined);
  const holdPluginRow = (row: Element | null) => {
    heldPluginRow.current = row
      ? { row, top: row.getBoundingClientRect().top }
      : undefined;
  };
  const selectedPlugin = catalog?.plugins.find(
    (plugin) => plugin.manifest.id === selectedPluginId,
  );
  const showingDetails =
    !pluginsPage && selected === "plugins" && !!selectedPlugin;
  const visibleReturn = (target: HTMLElement | null) =>
    covered(pluginSection.current) ? (detailFocusTarget() ?? target) : target;
  useEffect(() => {
    if (selected !== "plugins") {
      setSelectedPluginId(undefined);
      addressedPlugin.current = closingVisit.current = false;
    }
  }, [selected]);
  useEffect(() => {
    const element = layout.current;
    if (!showingDetails || !element) return;
    // Resizing can hide the focused catalog control; keep focus in details.
    // A hidden control's focus falls back to a container: the page, or the
    // Settings modal that hosts this layout.
    const observer = new ResizeObserver(() => {
      const active = document.activeElement;
      const close = detailsClose.current;
      const details = close?.closest("aside");
      if (
        covered(pluginSection.current) &&
        active &&
        (active.contains(element) ||
          (element.contains(active) && !details?.contains(active)))
      )
        close?.focus({ preventScroll: true });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [showingDetails]);
  useEffect(() => {
    if (selectedPluginId && catalog && !selectedPlugin) {
      pluginSection.current?.focus();
      setSelectedPluginId(undefined);
      navigation?.savePosition(PLUGIN_DETAILS, null);
    }
  }, [catalog, navigation, selectedPlugin, selectedPluginId]);
  const closePluginImport = () => {
    // "Open in Buzz" and "Open plugin" show their plugin before this dismissal
    // lands. An install finishing after Back closes nothing.
    if (
      navigation?.target.kind === "settings" &&
      navigation.target.pluginImport &&
      navigation.entryId === currentNavigation.current?.entryId
    )
      closingVisit.current = true;
    onPluginImportClosed?.();
  };
  const openInstalledPlugin = (id: string) => {
    if (pluginsPage && exploringPlugins && onInstalledRoute) {
      onInstalledRoute(id);
      return;
    }
    if (!pluginsPage) setLocalPluginFilter("installed");
    pluginTrigger.current =
      [
        ...(pluginSection.current?.querySelectorAll<HTMLButtonElement>(
          "button[data-plugin-id]",
        ) ?? []),
      ].find((button) => button.dataset.pluginId === id) ?? null;
    setActivationAttempt(undefined);
    showPluginDetails(id);
  };
  const closePluginDetails = () => {
    holdPluginRow(pluginTrigger.current);
    restorePluginFocus.current = true;
    setReviewPluginId(undefined);
    showPluginDetails(undefined);
    if (requestedPluginId) {
      closingVisit.current = true;
      onPluginDetailsClosed?.();
    }
  };
  useLayoutEffect(() => {
    const held = heldPluginRow.current;
    heldPluginRow.current = undefined;
    const port = held?.row.isConnected && scrollport(held.row);
    // Whole pixels: WebKit truncates a fractional scrollTop, so a sub-pixel
    // drift left after its own anchoring would otherwise move the row by 1px.
    const shift =
      held && port
        ? Math.round(held.row.getBoundingClientRect().top - held.top)
        : 0;
    if (port && shift) port.scrollTop += shift;
  });
  useLayoutEffect(() => {
    if (!selectedPlugin && restorePluginFocus.current) {
      restorePluginFocus.current = false;
      const visible = pluginGroups.some((group) =>
        group.plugins.some(
          (plugin) =>
            plugin.manifest.id === pluginTrigger.current?.dataset.pluginId,
        ),
      );
      (visible ? pluginTrigger.current : pluginSection.current)?.focus({
        preventScroll: true,
      });
    }
  }, [selectedPlugin, pluginGroups]);
  const selectedRunning = selectedPlugin
    ? activation[selectedPlugin.manifest.id]
    : undefined;
  const selectedFailure = selectedPlugin
    ? (selectedPlugin.error ??
      (selectedRunning?.revision === selectedPlugin.revision
        ? selectedRunning.error
        : null))
    : null;
  // Only what the sidebar shows now: an inactive plugin registers no cards or
  // providers, and community sections need a selected community. A decision
  // provider's settings are under Decisions API.
  const pluginSections = (id: string) =>
    sections.filter((section) =>
      section.id === "decisions"
        ? decisionProviders.some((provider) => provider.pluginId === id)
        : section.id === "speech"
          ? speechProviders.some((provider) => provider.pluginId === id)
          : contributed.some(
              (card) => card.key === section.id && card.pluginId === id,
            ),
    );
  const renderPluginGroup = (
    group: ReturnType<typeof groupPlugins>[number],
  ) => {
    const CategoryIcon = pluginCategoryIcon(group.id);
    return (
      <PluginListEntry
        {...listMotion}
        role={group.label ? "region" : undefined}
        aria-labelledby={
          group.label ? `plugin-category-${group.id}` : undefined
        }
        key={group.id}
      >
        {group.label && (
          <InlineHeader
            size="large"
            id={`plugin-category-${group.id}`}
            icon={
              coreView || installedView || group.id === "core" ? undefined : (
                <CategoryIcon size={18} />
              )
            }
            title={
              <span className={styles.pluginCategoryTitle}>
                <span
                  className={
                    group.id === "core" ? shelfStyles.coreTitle : undefined
                  }
                >
                  {group.label}
                </span>
                <span className={styles.pluginCount}>
                  {group.plugins.length}
                  <span className="sr-only">
                    {group.plugins.length === 1 ? " plugin" : " plugins"}
                  </span>
                </span>
              </span>
            }
          />
        )}
        <SettingsGroup layout={pluginsPage ? "plain" : "rows"}>
          <AnimatePresence initial={false} mode="popLayout" propagate>
            {group.plugins.map((plugin) => {
              const id = plugin.manifest.id;
              const metadata = pluginMetadata(plugin);
              const active = id === selectedPluginId;
              const access = pluginAccess(plugin);
              const accessReason = restrictedPlugin(plugin)
                ? accessMessage(plugin, access)
                : null;
              const running = activation[id];
              const failure =
                plugin.error ??
                (running?.revision === plugin.revision ? running.error : null);
              const updateAvailable =
                !!plugins.imports &&
                !managedBy(managed, id) &&
                pluginUpdateAvailable(updateSnapshot, plugin);
              return (
                <PluginListEntry key={id} {...listMotion}>
                  <article className={styles.plugin}>
                    <button
                      ref={
                        active
                          ? (target: HTMLButtonElement | null) => {
                              if (target) pluginTrigger.current = target;
                            }
                          : undefined
                      }
                      type="button"
                      data-plugin-id={id}
                      data-access-state={
                        plugin.enabled && accessReason ? "" : undefined
                      }
                      className={styles.pluginRow}
                      data-enabled={plugin.enabled}
                      aria-label={`View ${plugin.manifest.name} details`}
                      aria-description={[
                        plugin.manifest.description,
                        metadata.join(", "),
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      aria-expanded={
                        pluginsPage
                          ? pluginProduct === `installed:${id}`
                          : active
                      }
                      aria-controls={
                        !pluginsPage && active ? "plugin-details" : undefined
                      }
                      onClick={(event) => {
                        pluginTrigger.current = event.currentTarget;
                        holdPluginRow(event.currentTarget);
                        if (!active) setActivationAttempt(undefined);
                        showPluginDetails(
                          !pluginsPage && active ? undefined : id,
                        );
                      }}
                    >
                      <PluginRowContent
                        icon={<PluginIcon plugin={plugin} />}
                        title={plugin.manifest.name}
                        titleAccessory={
                          plugin.source === "bundled" && (
                            <CheckCircleIcon
                              size={14}
                              strokeWidth={2.5}
                              aria-hidden="true"
                            />
                          )
                        }
                        subtitle={plugin.manifest.description}
                        metadata={metadata}
                      />
                    </button>
                    <div className={styles.pluginRowAction}>
                      {plugin.enabled && accessReason && (
                        <span className="text-caption text-muted self-center">
                          {access === "checking" ? "Checking…" : "Unavailable"}
                        </span>
                      )}
                      {updateAvailable ? (
                        <Tooltip
                          content={null}
                          open={false}
                          disableHoverablePopup
                        >
                          <Button
                            size="sm"
                            variant="prominent"
                            disabled={busy}
                            aria-label={`Update ${plugin.manifest.name}`}
                            onClick={(event) => {
                              holdPluginRow(event.currentTarget);
                              setActivationAttempt(undefined);
                              showPluginDetails(id);
                              setReviewPluginId(id);
                            }}
                          >
                            Update
                          </Button>
                        </Tooltip>
                      ) : isRequiredPlugin(plugin) ? (
                        <Button variant="outline" size="sm" disabled>
                          Required
                        </Button>
                      ) : (
                        <Tooltip
                          content={accessReason}
                          {...(accessReason ? {} : { open: false })}
                          disableHoverablePopup
                        >
                          <Button
                            variant={
                              plugin.enabled
                                ? "subtle"
                                : accessReason
                                  ? "outline"
                                  : "prominent"
                            }
                            size="sm"
                            aria-label={`${pluginActionLabel(plugin, access)} ${plugin.manifest.name}`}
                            disabled={pluginToggleDisabled(
                              plugin,
                              access,
                              busy,
                            )}
                            loading={
                              !plugin.enabled &&
                              restrictedPlugin(plugin) &&
                              access === "checking"
                            }
                            aria-describedby={
                              accessReason ? `plugin-access-${id}` : undefined
                            }
                            focusableWhenDisabled
                            onClick={(event) => {
                              if (!pluginsPage && plugin.source === "bundled")
                                focusedToggle.current = {
                                  plugin,
                                  button: event.currentTarget,
                                };
                              togglePlugin(plugin);
                            }}
                          >
                            {pluginActionLabel(plugin, access)}
                          </Button>
                        </Tooltip>
                      )}
                      <PluginMenu
                        plugin={plugin}
                        plugins={plugins}
                        busy={busy}
                        label={`More actions for ${plugin.manifest.name}`}
                        store={pluginStore}
                        onRemoved={() => pluginSection.current?.focus()}
                        {...(updateAvailable
                          ? {
                              toggle: {
                                label: pluginActionLabel(plugin, access),
                                disabled: pluginToggleDisabled(
                                  plugin,
                                  access,
                                  busy,
                                ),
                                run: () => togglePlugin(plugin),
                              },
                            }
                          : {})}
                      />
                    </div>
                  </article>
                  {accessReason && (
                    <p id={`plugin-access-${id}`} className="sr-only">
                      {accessReason}
                    </p>
                  )}
                  {failure && (
                    <p
                      className={`${styles.pluginRowError} error text-body-sm`}
                    >
                      {failure}
                    </p>
                  )}
                  <PluginUpdateFailure
                    pluginId={id}
                    className={styles.pluginRowStatus}
                    returnFocus={() =>
                      Array.from(
                        pluginSection.current?.querySelectorAll<HTMLElement>(
                          "[data-plugin-id]",
                        ) ?? [],
                      ).find((row) => row.dataset.pluginId === id)
                    }
                  />
                </PluginListEntry>
              );
            })}
          </AnimatePresence>
        </SettingsGroup>
      </PluginListEntry>
    );
  };
  // The current community supplies the profile shown on the identity card.
  const relay = useSyncExternalStore(
    communities.relay.subscribe,
    communities.relay.snapshot,
  );
  const pluginStore = relay.status === "ready" ? relay.session : undefined;
  const authorizePluginGit = useCallback(
    async (repository: string) => {
      const connection = communities.relay.snapshot();
      return connection.status === "ready"
        ? ((await connection.session.authorizeGit?.(repository)) ?? null)
        : null;
    },
    [communities.relay],
  );
  // Keep announcements outside filtered rows and the covered narrow catalog.
  const announcement = (
    <div
      role={selected === "plugins" ? "alert" : undefined}
      className="sr-only"
    >
      {selected === "plugins" && activationFailure && attemptedPlugin
        ? `${attemptedPlugin.manifest.name}: ${activationFailure}`
        : selected === "plugins" && selectedFailure && selectedPlugin
          ? `${selectedPlugin.manifest.name}: ${selectedFailure}`
          : null}
    </div>
  );
  const renderPluginDetails = (
    plugin: PluginInfo,
    catalog: Catalog,
    close: () => void,
    inDialog = false,
  ) => {
    const id = plugin.manifest.id;
    const running = activation[id];
    return (
      <PluginDetails
        key={`${id}:${requestedPluginId ? navigation?.entryId : ""}`}
        plugin={plugin}
        inDialog={inDialog}
        openUpdateSettings={requestedPluginId === id}
        managed={managedBy(managed, id)}
        catalog={catalog}
        initialUpdateAvailable={
          !managedBy(managed, id) &&
          pluginUpdateAvailable(updateSnapshot, plugin)
        }
        updateChecks={updateChecks}
        authorizeGit={authorizePluginGit}
        store={pluginStore}
        reviewRequested={reviewPluginId === id}
        onReviewHandled={() => setReviewPluginId(undefined)}
        holdReview={installRequests?.holdReview}
        failure={
          plugin.error ??
          (running?.revision === plugin.revision ? running.error : null)
        }
        retryable={canRetryPlugin(plugin, running, !!externalPluginsPaused)}
        busy={busy}
        access={pluginAccess(plugin)}
        onCheckAccess={() => adminAccess?.retry(id)}
        plugins={plugins}
        onToggle={() => togglePlugin(plugin)}
        close={detailsClose}
        onClose={close}
        sections={pluginSections(id)}
        openSection={openSection}
      />
    );
  };
  const detail = (
    <>
      <div
        ref={detailElement}
        className={`${styles.detail} buzz-settings-page`}
        data-integrated={navigationPane || undefined}
      >
        <div hidden={selected !== "notifications"}>
          {visited.has("notifications") && (
            <NotificationSettings
              notifications={notifications}
              active={selected === "notifications"}
            />
          )}
        </div>
        <div hidden={selected !== "appearance"}>
          {visited.has("appearance") && (
            <AppearanceSettings
              appearance={appearance}
              active={selected === "appearance"}
              communities={communities}
            />
          )}
        </div>
        <div hidden={selected !== "shortcuts"}>
          {visited.has("shortcuts") && (
            <ShortcutSettings
              shortcuts={shortcuts}
              bindings={shortcutBindings}
              plugins={plugins}
            />
          )}
        </div>
        <div hidden={selected !== "agents"}>
          {visited.has("agents") && (
            <AgentSettings
              agents={agents}
              active={selected === "agents"}
              sectionPlugins={(section) =>
                sectionPlugins(
                  catalog?.plugins ?? [],
                  section,
                  externalPluginsPaused,
                )
              }
              navigation={navigation}
              onProvider={onProvider}
            />
          )}
        </div>
        {decisions && (
          <div hidden={selected !== "decisions"}>
            {visited.has("decisions") && (
              <DecisionsSettings
                decisions={decisions}
                active={() => selected === "decisions"}
                onSection={openSection}
              />
            )}
          </div>
        )}
        {speech && (
          <div hidden={selected !== "speech"}>
            {visited.has("speech") && (
              <SpeechSettings
                speech={speech}
                community={relay.status === "ready" ? relay.origin : undefined}
                active={() => selected === "speech"}
                onSection={openSection}
              />
            )}
          </div>
        )}
        <div hidden={selected !== "updates"}>
          {visited.has("updates") && (
            <UpdateSettings updates={updates} active={selected === "updates"} />
          )}
        </div>
        {contributed.map(
          (card) =>
            selected === card.key && (
              <OwnedContribution key={card.key} entry={card} registry={cards}>
                {(entry, active) => {
                  const Card = entry.component;
                  return (
                    <Card
                      active={active}
                      navigation={navigation}
                      {...(!card.group && selectedCommunity
                        ? { community: selectedCommunity }
                        : {})}
                    />
                  );
                }}
              </OwnedContribution>
            ),
        )}
        {departureCommunity && selected === "leave-community" && (
          <CommunityDepartureSettings
            key={`${client.viewer}:${departureCommunity.id}`}
            communities={communities}
            community={departureCommunity}
            onPending={(pending) => {
              onDeparturePending?.(pending);
              setDeparture(
                pending
                  ? { community: departureCommunity, viewer: client.viewer }
                  : null,
              );
            }}
            onRemoved={() => {
              contentFocus.current = "profile";
              if (onSection) onSection("profile");
              else setSelected("profile");
            }}
          />
        )}
        <div hidden={selected !== "profile"}>
          {visited.has("profile") && (
            <ProfileSettings
              key={`${client.viewer}:${selectedCommunity?.id ?? "local"}`}
              communities={communities}
              community={selectedCommunity}
              onUnsavedChange={onUnsavedChange}
            />
          )}
        </div>
        {selectedCommunity && (
          <div hidden={selected !== "local-settings"}>
            {visited.has("local-settings") && (
              <CommunityLocalSettings
                key={`${client.viewer}:${selectedCommunity.id}`}
                communities={communities}
                community={selectedCommunity}
                viewer={client.viewer}
              />
            )}
          </div>
        )}
        {selected === "identity" && (
          <IdentitySettings
            key={client.viewer}
            viewer={client.viewer}
            identity={identity}
            federatedIdentity={federatedIdentity}
            memberships={client.memberships}
            builderlabIdentity={builderlabIdentity}
            openBuilderlab={
              openSection &&
              contributed.some((card) => card.key === "block.builderlab/login")
                ? () => openSection("block.builderlab/login")
                : undefined
            }
            profileSession={
              relay.viewer === client.viewer &&
              (relay.status === "ready" || relay.cached)
                ? relay.session
                : undefined
            }
            community={selectedCommunity}
            accountRows={
              identityCards.length
                ? identityCards.map(
                    (card) =>
                      card.identityRow && (
                        <OwnedContribution
                          key={card.key}
                          entry={card}
                          registry={cards}
                        >
                          {(entry, active) => {
                            const Row = entry.identityRow;
                            return Row ? <Row active={active} /> : null;
                          }}
                        </OwnedContribution>
                      ),
                  )
                : undefined
            }
            landing={landing}
          />
        )}
        {selected === "security" && (
          <SecuritySettings viewer={identity ? client.viewer : undefined} />
        )}
        {developerMode && (
          <div hidden={selected !== "developer"}>
            {visited.has("developer") && <DeveloperSettings />}
          </div>
        )}
        <div
          hidden={selected !== "plugins"}
          className={pluginsPage ? styles.pluginPage : undefined}
        >
          {pluginsPage && visited.has("plugins") && (
            <PanelHeader
              title={
                <PanelHeaderLabel
                  title="Plugins"
                  icon={<PuzzleIcon size={16} />}
                />
              }
              actions={
                plugins.imports && catalog ? (
                  <span ref={setPluginImportActions} />
                ) : undefined
              }
            />
          )}
          {visited.has("plugins") && (
            <section
              ref={pluginSection}
              tabIndex={-1}
              aria-labelledby={
                pluginsPage ? undefined : "plugin-settings-title"
              }
              aria-label={
                pluginsPage
                  ? exploringPlugins
                    ? "Explore plugins"
                    : "Installed plugins"
                  : undefined
              }
              className={pluginsPage ? styles.pluginPageContent : undefined}
            >
              {!pluginsPage && (
                <motion.div {...layoutMotion} className={styles.pluginHeading}>
                  <Header
                    id="plugin-settings-title"
                    title="Manage plugins"
                    actions={
                      plugins.imports && catalog ? (
                        <span ref={setPluginImportActions} />
                      ) : undefined
                    }
                  />
                </motion.div>
              )}
              {catalog && (
                <AgentPluginRequests
                  plugins={plugins}
                  catalog={catalog}
                  busy={busy}
                  authorizeGit={authorizePluginGit}
                  holdReview={installRequests?.holdReview}
                  fallbackFocus={() => pluginSection.current}
                />
              )}
              {catalog &&
                pluginsPage &&
                activePluginTab === "all" &&
                !publisherCategory &&
                !focusedShelf &&
                onMarketplaceCategory && (
                  <PluginIntro
                    core={pluginInventory.core}
                    categories={
                      new Set(
                        publisherCatalog.listings?.map((item) => item.category),
                      )
                    }
                    onBrowse={onMarketplaceCategory}
                  />
                )}
              {catalog && intro && (
                <header className={styles.pluginIntro}>
                  <h1 id="plugin-view-title" className={styles.pluginHeadline}>
                    {coreView ? (
                      <span className={shelfStyles.coreTitle}>
                        {intro.title}
                      </span>
                    ) : (
                      intro.title
                    )}
                  </h1>
                  <p className="m-0 text-pretty text-body text-secondary">
                    {intro.description}
                  </p>
                  {installedView && (
                    <div className="justify-self-center">
                      {pluginSortControl}
                    </div>
                  )}
                </header>
              )}
              {catalog && (
                <div className={styles.pluginToolbar}>
                  {showPluginBack ? (
                    <Button
                      variant="subtle"
                      size="md"
                      onClick={() => {
                        if (publisherCategory) onMarketplaceCategory?.(null);
                        else {
                          if (communityView) setCommunityQuery("");
                          else setMarketplaceQuery("");
                          onPluginTabChange?.("all");
                        }
                      }}
                    >
                      <CaretLeftIcon size={16} aria-hidden="true" />
                      Back
                    </Button>
                  ) : pluginsPage ? (
                    <div ref={pluginTabControl} className="min-w-0">
                      <Tabs
                        variant="pills"
                        label="Plugins"
                        items={nativePluginTabs}
                        value={activePluginTab}
                        onReselect={() => setExpandedShelf(undefined)}
                        onValueChange={(tab) => onPluginTabChange?.(tab)}
                      />
                    </div>
                  ) : (
                    <Tabs
                      variant="panel"
                      label="Plugins"
                      items={pluginTabs}
                      value={localPluginFilter}
                      onValueChange={setLocalPluginFilter}
                    />
                  )}
                  {pluginsPage ? (
                    <div className={styles.pluginBrowseTools}>
                      {showPluginBack &&
                        !publisherCategory &&
                        (coreView
                          ? pluginSortControl
                          : communityView
                            ? communitySortControl
                            : browseSortControl)}
                      {!publisherCategory && (
                        <div
                          className={styles.pluginSearchReveal}
                          data-open={searchExpanded || undefined}
                        >
                          {!searchExpanded && (
                            <IconButton
                              ref={searchTrigger}
                              aria-label="Search plugins"
                              size="sm"
                              icon={
                                <MagnifyingGlassIcon
                                  size={16}
                                  aria-hidden="true"
                                />
                              }
                              onClick={() => setSearchOpen(true)}
                            />
                          )}
                          <div
                            className={styles.pluginSearchInput}
                            inert={!searchExpanded}
                            aria-hidden={!searchExpanded}
                          >
                            {pluginSearchField}
                          </div>
                        </div>
                      )}
                      {browseLayoutControl}
                    </div>
                  ) : (
                    (!browseActive || !publisherSlug) && (
                      <div className={styles.pluginSearch}>
                        {pluginSearchField}
                      </div>
                    )
                  )}
                </div>
              )}
              {catalog && installRequest && installRequests && (
                <UrlInstallRequestReview
                  key={installRequest.id}
                  request={installRequest}
                  requests={installRequests}
                  plugins={plugins}
                  catalog={catalog}
                  busy={busy}
                  returnFocus={() => pluginSection.current}
                  onOpenInstalled={openInstalledPlugin}
                />
              )}
              {catalog &&
                urlLink &&
                !waitingForLinkedListing &&
                !addressedProduct?.startsWith("publisher:") && (
                  <UrlPluginInstallReview
                    key={`url:${navigation?.entryId}`}
                    plugins={plugins}
                    catalog={catalog}
                    busy={busy}
                    source={urlLink}
                    requester={
                      publisherSlug !== undefined
                        ? publisherCatalogName
                        : "A link"
                    }
                    holdReview={installRequests?.holdReview}
                    returnFocus={() => pluginSection.current}
                    onOpenInstalled={openInstalledPlugin}
                    onClose={closePluginImport}
                  />
                )}
              {catalog ? (
                <PluginImport
                  key={
                    linkedPlugin && !("url" in linkedPlugin)
                      ? navigation?.entryId
                      : "add"
                  }
                  initialGit={
                    linkedPlugin && !("url" in linkedPlugin)
                      ? linkedPlugin
                      : undefined
                  }
                  requestSignal={navigation?.signal}
                  onClosed={closePluginImport}
                  actionTarget={pluginImportActions}
                  request={
                    installRequest && !isUrlInstallSource(installRequest.source)
                      ? { ...installRequest, source: installRequest.source }
                      : undefined
                  }
                  onRequestSettled={installRequests?.settle}
                  onRequestClaimed={installRequests?.claim}
                  onRequestConfirmed={installRequests?.confirm}
                  onRequestEnded={installRequests?.end}
                  holdReview={installRequests?.holdReview}
                  productDialog={
                    communityDetailOpen ? (productHost ?? undefined) : undefined
                  }
                  productRequestOrigin={marketplacePluginId}
                  onProductReviewOpenChange={setCommunityReviewOpen}
                  productVisit={pluginProduct === addressedProduct}
                  plugins={plugins}
                  catalog={catalog}
                  busy={busy}
                  authorizeGit={authorizePluginGit}
                  onOpenInstalled={openInstalledPlugin}
                  returnFocus={() =>
                    productContent.current ??
                    visibleReturn(null) ??
                    pluginSection.current
                  }
                />
              ) : configuration.status === "recovery" ? (
                <RecoveryScreen plugins={plugins} />
              ) : (
                <p role="status">
                  Plugin settings are unavailable. Profile and Appearance still
                  work.
                </p>
              )}

              <div>
                <div>
                  {externalPluginsPaused && (
                    <p role="status" className="text-body-sm text-subtle">
                      External plugins are paused for this launch. Your saved
                      enabled settings are unchanged; you can still manage
                      plugins here.
                    </p>
                  )}
                  {selected === "plugins" && refreshError && (
                    <ToastNotice
                      title="Plugin settings couldn’t refresh"
                      description={`Showing the last available configuration; retrying automatically. ${refreshError}`}
                    />
                  )}
                  {selected === "plugins" && error && (
                    <ToastNotice
                      title="Plugin change wasn’t confirmed"
                      description={`Check the current settings before trying again. ${error}`}
                      onDismiss={plugins.dismissError}
                      closeLabel="Dismiss"
                    />
                  )}
                </div>
                {catalog &&
                  (pluginsPage ? nativePluginPanels : pluginTabs).map(
                    ({ value: filter, panelId }) => {
                      const shelfPage =
                        pluginsPage &&
                        (filter === "core" ||
                          filter === "marketplace" ||
                          filter === "community");
                      const catalogTab =
                        filter === "all" || filter === "marketplace";
                      return (
                        <div
                          key={filter}
                          hidden={filter !== pluginFilter}
                          className={
                            filter === pluginFilter
                              ? styles.pluginCategories
                              : undefined
                          }
                          id={panelId}
                          {...(publisherCategory && filter === pluginFilter
                            ? {}
                            : shelfPage
                              ? {
                                  role: "region",
                                  "aria-labelledby": "plugin-view-title",
                                }
                              : {
                                  role: "tabpanel",
                                  "aria-labelledby": `${panelId}-tab`,
                                })}
                        >
                          {filter === pluginFilter && expandedShelf && (
                            <div>
                              <Button
                                size="sm"
                                variant="subtle"
                                onClick={() => setExpandedShelf(undefined)}
                              >
                                Show all sections
                              </Button>
                            </div>
                          )}
                          {filter === "installed" &&
                            installedUpdateCards.length > 0 && (
                              <PluginShelf
                                title="Updates available"
                                onShowMore={expandShelf("updates")}
                                rows={browseView === "rows"}
                                cards={installedUpdateCards}
                                onOpen={openPluginProduct}
                              />
                            )}
                          {filter === pluginFilter &&
                            (filter === "installed" ||
                              coreView ||
                              (catalogTab && showBrowseRows)) &&
                            !publisherCategory &&
                            focusedShelf !== "updates" && (
                              <>
                                {pluginGroups.length === 0 &&
                                  matchingRecommendations.length === 0 &&
                                  (!pluginsPage || !catalogTab) && (
                                    <EmptyState
                                      icon={<SquaresFourIcon size={24} />}
                                      title={
                                        pluginFiltersActive
                                          ? "No plugins match"
                                          : "No plugins to show"
                                      }
                                      description={
                                        pluginFiltersActive
                                          ? "Try another search."
                                          : undefined
                                      }
                                      action={
                                        pluginFiltersActive ? (
                                          <Button
                                            variant="subtle"
                                            onClick={() => {
                                              if (browseActive)
                                                setMarketplaceQuery("");
                                              else setPluginQuery("");
                                              pluginSearch.current?.focus();
                                            }}
                                          >
                                            Clear search
                                          </Button>
                                        ) : undefined
                                      }
                                    />
                                  )}
                                {pluginsPage &&
                                browseView === "cards" &&
                                !alphabetical ? (
                                  pluginGroups.map((group) => (
                                    <PluginShelf
                                      key={group.id}
                                      title={group.label}
                                      titleClassName={
                                        group.id === "core"
                                          ? shelfStyles.coreTitle
                                          : undefined
                                      }
                                      rows={false}
                                      cards={group.plugins.map(resultCard)}
                                      onOpen={openPluginProduct}
                                    />
                                  ))
                                ) : pluginsPage && browseView === "cards" ? (
                                  <PluginCards
                                    cards={pluginGroups.flatMap((group) =>
                                      group.plugins.map(resultCard),
                                    )}
                                    onOpen={openPluginProduct}
                                  />
                                ) : (
                                  <AnimatePresence
                                    initial={false}
                                    mode="popLayout"
                                  >
                                    {pluginGroups.map(renderPluginGroup)}
                                  </AnimatePresence>
                                )}
                              </>
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            publisherCategory &&
                            categoryCore && (
                              <PluginShelf
                                title="Core"
                                titleClassName={shelfStyles.coreTitle}
                                rows={browseView === "rows"}
                                cards={categoryCore}
                                onOpen={openPluginProduct}
                              />
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            (!showPublisherCatalog || !!focusedShelf) &&
                            exploreShelves()}
                          {filter === pluginFilter &&
                            catalogTab &&
                            !publisherCategory &&
                            !focusedShelf && (
                              <ManagedPlugins
                                onBrowse={
                                  pluginsPage
                                    ? (id) =>
                                        openPluginProduct(`recommended:${id}`)
                                    : undefined
                                }
                                matchingRows={
                                  showBrowseRows && !matchingCards
                                    ? matchingRecommendations
                                    : []
                                }
                                listings={publisherCatalog.listings}
                                installCounts={installCounts}
                                plugins={plugins}
                                managed={managed}
                                catalog={catalog}
                                busy={busy}
                                authorizeGit={authorizePluginGit}
                                holdReview={installRequests?.holdReview}
                              />
                            )}
                          {filter === pluginFilter &&
                            catalogTab &&
                            showPublisherCatalog &&
                            inShelf("publisher") && (
                              <PublisherMarketplace
                                data={publisherCatalog}
                                installCounts={installCounts}
                                renderShelves={
                                  focusedShelf ? undefined : exploreShelves
                                }
                                onShowMore={
                                  marketplacePreview
                                    ? openMarketplace
                                    : undefined
                                }
                                category={publisherCategory}
                                leadingCards={featuredCards}
                                excludeIds={categoryCore?.map(
                                  (card) => card.id,
                                )}
                                onOpenLeading={openPluginProduct}
                                onBrowseCategory={
                                  pluginsPage && !focusedShelf
                                    ? onMarketplaceCategory
                                    : undefined
                                }
                                browseOrder={
                                  pluginsPage
                                    ? marketplacePreview
                                      ? "popularity"
                                      : browseOrder
                                    : undefined
                                }
                                view={pluginsPage ? browseView : "rows"}
                                browseControls={
                                  marketplaceView ? (
                                    false
                                  ) : pluginsPage && !marketplacePreview ? (
                                    <div
                                      className={styles.publisherBrowseControls}
                                    >
                                      <InlineHeader
                                        size="large"
                                        level={2}
                                        title={publisherCatalogName}
                                      />
                                      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
                                        {browseSortControl}
                                      </div>
                                    </div>
                                  ) : undefined
                                }
                                slug={
                                  pluginsPage ? null : (publisherSlug ?? null)
                                }
                                query={
                                  publisherCategory ? "" : marketplaceQuery
                                }
                                catalog={catalog}
                                onOpen={(slug, trigger) => {
                                  if (publisherCategory && slug) {
                                    openPluginProduct(
                                      `publisher:${slug}`,
                                      trigger,
                                    );
                                    return;
                                  }
                                  if (slug && trigger)
                                    routedPublisherOpener.current = {
                                      slug,
                                      element: trigger,
                                    };
                                  onMarketplaceRoute(slug);
                                }}
                                onInstall={onMarketplaceRoute}
                                onManage={openInstalledPlugin}
                              />
                            )}
                          {(catalogTab || filter === "community") &&
                            (filter === pluginFilter ||
                              (!pluginsPage && communityDetailOpen)) &&
                            selected === "plugins" &&
                            (pluginsPage || !publisherSlug) &&
                            !publisherCategory &&
                            !focusedShelf &&
                            pages && (
                              <PluginsMarketplace
                                full={communityView}
                                query={
                                  communityView
                                    ? communityQuery
                                    : marketplaceQuery
                                }
                                renderGroup={
                                  pluginsPage ? renderCommunityGroup : undefined
                                }
                                sort={
                                  communityView
                                    ? communityOrder
                                    : !marketplacePreview &&
                                        browseOrder === "alphabetical"
                                      ? "name"
                                      : undefined
                                }
                                publish={
                                  pluginsPage ? setCommunityCatalog : undefined
                                }
                                pages={pages}
                                plugin={catalog.plugins.find(
                                  ({ manifest }) =>
                                    manifest.id === marketplacePluginId,
                                )}
                                busy={busy}
                                onOpenListing={
                                  pluginsPage
                                    ? (slug) =>
                                        openPluginProduct(`community:${slug}`)
                                    : undefined
                                }
                                onEnable={togglePlugin}
                                onManage={openInstalledPlugin}
                              />
                            )}
                        </div>
                      );
                    },
                  )}
              </div>
            </section>
          )}
        </div>
      </div>
      {showingDetails &&
        selectedPlugin &&
        catalog &&
        renderPluginDetails(selectedPlugin, catalog, closePluginDetails)}
    </>
  );
  const productId = pluginProduct?.slice(pluginProduct.indexOf(":") + 1);
  const productPlugin = catalog?.plugins.find(
    ({ manifest }) => manifest.id === productId,
  );
  const renderProduct = (body: ReactNode, returning = false) => (
    <Dialog
      open
      title="Plugin details"
      placement="inline"
      container={productHost}
      size="medium"
      chromeSpacing="padded"
      visit={pluginProduct === addressedProduct}
      initialFocus={() =>
        ((returning || returningToProduct.current) &&
          productContent.current?.querySelector<HTMLElement>(
            "[data-plugin-install-action]",
          )) ||
        productContent.current
      }
      onOpenChange={(open) => {
        if (!open) closePluginProduct();
      }}
      onEscape={() => behindModal(productContent.current)}
      finalFocus={() =>
        productOpener.current?.isConnected
          ? productOpener.current
          : pluginSection.current
      }
    >
      <div ref={productContent} data-plugin-product="" tabIndex={-1}>
        {announcement}
        {body}
      </div>
    </Dialog>
  );
  const productDialog =
    pluginsPage &&
    selected === "plugins" &&
    productHost &&
    catalog &&
    productId &&
    pluginProduct &&
    !(communityDetailOpen && communityReviewOpen) &&
    (checkout ? (
      <UrlPluginInstallReview
        plugins={plugins}
        catalog={catalog}
        busy={busy}
        source={checkout}
        requester={publisherCatalogName}
        productDialog={productHost}
        visit={pluginProduct === addressedProduct}
        holdReview={installRequests?.holdReview}
        returnFocus={() => null}
        onOpenInstalled={openInstalledPlugin}
        onClose={() => {
          returningToProduct.current = true;
          setCheckout(undefined);
        }}
      />
    ) : pluginProduct.startsWith("recommended:") ? (
      <ManagedPlugins
        detailId={productId}
        listings={publisherCatalog.listings}
        plugins={plugins}
        managed={managed}
        catalog={catalog}
        busy={busy}
        authorizeGit={authorizePluginGit}
        holdReview={installRequests?.holdReview}
        productDialog={productHost}
        productVisit={pluginProduct === addressedProduct}
        renderProduct={renderProduct}
        onProductInstalled={closePluginProduct}
      />
    ) : (
      renderProduct(
        pluginProduct.startsWith("publisher:") ? (
          <PublisherMarketplace
            data={publisherCatalog}
            slug={productId}
            catalog={catalog}
            product
            onOpen={closePluginProduct}
            onInstall={(_slug, source) => setCheckout(source)}
            onManage={openInstalledPlugin}
          />
        ) : pluginProduct.startsWith("community:") && pages ? (
          <PluginsMarketplace
            snapshot={communityCatalog}
            pages={pages}
            plugin={catalog.plugins.find(
              ({ manifest }) => manifest.id === marketplacePluginId,
            )}
            busy={busy}
            slug={productId}
            onCloseListing={closePluginProduct}
            onOpenListing={(slug) => openPluginProduct(`community:${slug}`)}
            onEnable={togglePlugin}
            onManage={openInstalledPlugin}
            product
          />
        ) : productPlugin ? (
          renderPluginDetails(productPlugin, catalog, closePluginProduct, true)
        ) : (
          <p role="status">This plugin is unavailable.</p>
        ),
      )
    ));
  // The Settings modal supplies its own frame, title and section navigation.
  if (navigationPane)
    return (
      <div
        className={styles.navigationPane}
        data-plugin-page={pluginsPage || undefined}
        data-plugin-catalog={selected === "plugins" || undefined}
      >
        {!productDialog && announcement}
        <div
          ref={setPluginLayout}
          className={styles.layout}
          data-plugin-detail={showingDetails ? "" : undefined}
        >
          {detail}
          {productDialog}
        </div>
      </div>
    );
  return (
    <div className={styles.root}>
      <Panel aria-labelledby="settings-title">
        {announcement}
        <div
          ref={layout}
          className={styles.layout}
          data-plugin-detail={showingDetails ? "" : undefined}
        >
          <aside className={styles.sidebar}>
            <div className={styles.sidebarHeader}>
              <h1 id="settings-title" className="m-0 text-label">
                Settings
              </h1>
            </div>
            <nav aria-label="Settings sections" className={styles.navigation}>
              <SidebarNavigation wrapSections>
                {departureCommunity && (
                  <NavigationSection>
                    <CommunityAddress
                      communities={communities}
                      community={departureCommunity}
                    />
                  </NavigationSection>
                )}
                {groups.map((group) => (
                  <NavigationSection key={group.id} label={group.label}>
                    {group.sections.map(({ id, label, icon: Icon }) => (
                      <NavigationItem
                        label={label}
                        icon={Icon && <Icon aria-hidden="true" size={18} />}
                        selected={selected === id}
                        {...(id === "plugins" && pendingCount > 0
                          ? {
                              trailing: (
                                <RecommendationCount count={pendingCount} />
                              ),
                            }
                          : {})}
                        type="button"
                        key={id}
                        aria-current={selected === id ? "page" : undefined}
                        onClick={(event) => {
                          event.currentTarget.focus();
                          if (onSection) onSection(id);
                          else setSelected(id);
                        }}
                      />
                    ))}
                  </NavigationSection>
                ))}
              </SidebarNavigation>
            </nav>
          </aside>
          {detail}
        </div>
      </Panel>
    </div>
  );
}

function UrlInstallRequestReview({
  request,
  requests,
  ...props
}: Omit<
  Parameters<typeof UrlPluginInstallReview>[0],
  "source" | "requester" | "request" | "holdReview"
> & {
  request: PluginInstallRequest;
  requests: PluginInstallRequests;
}) {
  if (!isUrlInstallSource(request.source)) return null;
  return (
    <UrlPluginInstallReview
      {...props}
      source={request.source}
      requester={request.origin.name}
      holdReview={requests.holdReview}
      request={{ ...requests, id: request.id }}
    />
  );
}
