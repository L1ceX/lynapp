export type ModLoader = "vanilla" | "fabric" | "forge" | "quilt" | "neoforge";

export type ModProvider = "modrinth" | "curseforge";

export type ModrinthProjectType = "mod" | "resourcepack" | "shader" | "datapack" | "modpack";

export interface InstalledMod {
  id: string;
  provider: ModProvider;
  projectId: string;
  versionId?: string;
  name: string;
  slug?: string;
  fileName?: string;
  iconUrl?: string;
  installedAt: string;
  status: "installed" | "queued" | "failed";
  projectType?: ModrinthProjectType;
}

export interface LauncherInstance {
  id: string;
  name: string;
  gameVersion: string;
  loader: ModLoader;
  loaderVersion?: string;
  directory: string;
  icon: string;
  javaPath?: string;
  maxMemoryMb?: number;
  extraJvmArgs?: string;
  createdAt: string;
  updatedAt: string;
  lastPlayedAt?: string;
  mods: InstalledMod[];
}

export interface EffectsSettings {
  enabled: boolean;
  background: boolean;
  springs: boolean;
  launch: boolean;
  cascade: boolean;
  cards: boolean;
  details: boolean;
}

export const EFFECTS_DEFAULTS: EffectsSettings = {
  enabled: true,
  background: true,
  springs: true,
  launch: true,
  cascade: true,
  cards: true,
  details: true
};

export type AfterLaunchAction = "keep" | "hide" | "close";

export type AppLanguage = "en" | "ru" | "be";

export type GameVersionType = "release" | "snapshot" | "beta" | "alpha";

export interface GameVersionInfo {
  id: string;
  type: GameVersionType;
}

export type VersionTypeFilter = Record<GameVersionType, boolean>;

export interface HomeWidgetLayout {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  hidden?: boolean;
  customH?: boolean;
}

export type PageBoardId = "launcher" | "visuals" | "accounts" | "skins" | "instGeneral" | "instRuntime" | "instContent";

export type PageLayouts = Partial<Record<PageBoardId, HomeWidgetLayout[]>>;

export type RailSide = "left" | "right" | "top" | "bottom";

export type LaunchPlace = "header" | "tabs" | "floating";

export interface NavLayout {
  rail?: string[];
  tabs?: string[];
  hiddenTabs?: string[];
  railSide?: RailSide;
  sidebarSide?: "left" | "right";
  sidebarWidth?: number;
  tabsSide?: RailSide;
  launchPlace?: LaunchPlace;
}

export const VERSION_TYPES_DEFAULTS: VersionTypeFilter = { release: true, snapshot: false, beta: false, alpha: false };

export interface LauncherSettings {
  javaPath: string;
  javaPaths: Record<string, string>;
  maxMemoryMb: number;
  extraJvmArgs: string;
  launcherDataDir: string;
  concurrentDownloads: number;
  afterLaunch: AfterLaunchAction;
  discordPresence: boolean;
  discordHideInstance: boolean;
  betaUpdates: boolean;
  updateEdition?: UpdateEdition;
  autoInstallDependencies: boolean;
  versionTypes: VersionTypeFilter;
  homeLayout?: HomeWidgetLayout[];
  navLayout?: NavLayout;
  pageLayouts?: PageLayouts;
  microsoftClientId: string;
  language: AppLanguage;
  theme: Record<string, string>;
  glowEnabled: boolean;
  glowSize: number;
  glowSpeed: number;
  animationsEnabled: boolean;
  animationSpeed: number;
  liquidGlass: boolean;
  effects: EffectsSettings;
  activeSkinId: string | null;
  fontFamily?: string;
}

export interface CustomFontInfo {
  id: string;
  name: string;
  fileName: string;
  dataUrl: string;
}

export interface AddCustomFontResult {
  added: CustomFontInfo | null;
  fonts: CustomFontInfo[];
}

export interface GoogleFontInfo {
  family: string;
  category: string;
  cyrillic: boolean;
  popularity: number;
  weights: number[];
}

export interface SkinMeta {
  id: string;
  name: string;
  slim: boolean;
  addedAt: string;
  accountId?: string | null;
}

export interface SkinInfo extends SkinMeta {
  dataUrl: string;
}

export interface CapeInfo {
  id: string;
  alias: string;
  url: string;
  active: boolean;
}

export interface AccountState {
  id: string;
  kind: "microsoft" | "offline" | "ely";
  status: "signed-out" | "pending" | "signed-in" | "offline";
  profileName?: string;
  minecraftUuid?: string;
  expiresAt?: string;
  message?: string;
  userCode?: string;
  verificationUri?: string;
  loginExpiresAt?: string;
  minecraftAccessToken?: string;
  microsoftRefreshToken?: string;
  elyAccessToken?: string;
  elyClientToken?: string;
  elyRefreshToken?: string;
  elyAuthMode?: "oauth2" | "yggdrasil";
  xboxUhs?: string;
  activeSkinId?: string | null;
  addedAt?: string;
}

export interface AccountsState {
  accounts: AccountState[];
  activeAccountId: string | null;
}

export type UpdateStatusKind = "checking" | "up-to-date" | "available" | "downloading" | "ready" | "error";

export type UpdateEdition = "tauri" | "electron";

export interface UpdateReleaseInfo {
  version: string;
  prerelease: boolean;
}

export interface UpdateStatus {
  kind: UpdateStatusKind;
  version?: string;
  edition?: UpdateEdition;
  percent?: number;
  message?: string;
  latestTauri?: UpdateReleaseInfo | null;
  latestElectron?: UpdateReleaseInfo | null;
}

export interface BootstrapState {
  settings: LauncherSettings;
  instances: LauncherInstance[];
  activeInstanceId: string | null;
  accounts: AccountState[];
  activeAccountId: string | null;
  storagePath: string;
  javaCandidates: string[];
  appVersion: string;
  curseforgeAvailable: boolean;
  systemMemoryMb: number;
  maxMemoryMb: number;
}

export interface JavaRuntimeState {
  requiredMajor: number;
  major: number;
  path: string;
  source: "configured" | "system" | "downloaded";
  installedNow: boolean;
  message: string;
}

export interface JavaInstallation {
  major: number;
  path: string;
  valid: boolean;
  source: "configured" | "system" | "downloaded" | "missing";
  message: string;
}

export type LocalContentKind = "mod" | "resourcepack" | "shader" | "datapack";

export type InstanceFolder = "root" | "logs" | "saves" | "screenshots" | LocalContentKind;

export interface LocalContentItem {
  kind: LocalContentKind;
  fileName: string;
  displayName: string;
  world?: string;
  iconUrl?: string;
  size: number;
  modified: string;
  enabled: boolean;
  source: "modrinth" | "curseforge" | "manual" | "missing";
  duplicateOf?: string;
  dependents?: string[];
}

export interface ContentImportResult {
  added: Array<{ fileName: string; kind: LocalContentKind }>;
  skipped: Array<{ fileName: string; reason: "exists" | "unknown" | "unsupported" | "failed" }>;
}

export type ExternalLauncherId = "modrinth" | "prism" | "polymc" | "multimc" | "curseforge" | "minecraft" | "legacy";

export interface ExternalInstance {
  key: string;
  launcher: ExternalLauncherId;
  name: string;
  gameVersion: string;
  loader: ModLoader | null;
  loaderVersion?: string;
  directory: string;
  mods: number;
  worlds: number;
  lastPlayed?: string;
  iconDataUrl?: string;
  maxMemoryMb?: number;
  extraJvmArgs?: string;
  issue?: string;
}

export interface ExternalLauncher {
  key: string;
  id: ExternalLauncherId;
  root: string;
  instances: ExternalInstance[];
  error?: string;
}

export interface ExternalImportProgress {
  key: string;
  index: number;
  total: number;
  phase: "create" | "copy" | "detect" | "done" | "failed";
  message?: string;
}

export interface ExternalImportResult {
  imported: Array<{ key: string; instanceId: string; name: string }>;
  failed: Array<{ key: string; name: string; reason: string }>;
}

export interface ModVersionInfo {
  id: string;
  name: string;
  versionNumber: string;
  versionType: "release" | "beta" | "alpha";
  datePublished: string;
  gameVersions: string[];
  loaders: string[];
  fileName: string;
  size: number;
  compatible: boolean;
  provider?: ModProvider;
  projectId?: string;
  distributionBlocked?: boolean;
  websiteUrl?: string;
}

export interface ModDependencyItem {
  projectId: string;
  provider: ModProvider;
  versionId?: string;
  versionNumber?: string;
  title: string;
  slug?: string;
  author?: string;
  summary: string;
  iconUrl?: string;
  dependencyType: "required" | "optional";
  installed: boolean;
  compatible: boolean;
  distributionBlocked?: boolean;
  websiteUrl?: string;
}

export interface ModInstallPlan {
  targetVersion: ModVersionInfo | null;
  hasCompatibleVersion: boolean;
  versions: ModVersionInfo[];
  dependencies: ModDependencyItem[];
}

export interface ContentUpdateReport {
  items: ContentUpdateInfo[];
  incomplete: boolean;
}

export interface ContentUpdateInfo {
  projectId: string;
  projectType: ModrinthProjectType;
  fileName: string;
  currentVersionId?: string;
  currentVersionNumber?: string;
  latest: ModVersionInfo | null;
  incompatible?: ContentIncompatibility;
}

export interface ContentIncompatibility {
  gameVersion?: string;
  loader?: string;
  supportedGameVersions: string[];
  supportedLoaders: string[];
}

export interface ModSearchResult {
  id: string;
  provider: ModProvider;
  title: string;
  slug?: string;
  author?: string;
  summary: string;
  iconUrl?: string;
  downloads?: number;
  follows?: number;
  dateModified?: string;
  categories: string[];
  projectType: ModrinthProjectType;
  websiteUrl?: string;
  distributionBlocked?: boolean;
}

export type ModSortIndex = "relevance" | "downloads" | "follows" | "newest" | "updated";

export interface ModSearchResponse {
  results: ModSearchResult[];
  totalHits: number;
}

export interface LoginStartResult {
  status: "missing-client-id" | "signed-in" | "failed";
  message: string;
}

export interface LaunchResult {
  ok: boolean;
  message: string;
  logPath?: string;
  pid?: number;
  java?: JavaRuntimeState;
}

export interface QuickPlayTarget {
  kind: "singleplayer" | "multiplayer";
  value: string;
}

export interface WorldBackupInfo {
  id: string;
  fileName: string;
  size: number;
  createdAt: string;
}

export interface WorldInfo {
  folderName: string;
  name: string;
  lastPlayed: string | null;
  gameMode: "survival" | "creative" | "adventure" | "spectator";
  hardcore: boolean;
  cheats: boolean;
  versionName?: string;
  size: number;
  iconDataUrl?: string;
  backups: WorldBackupInfo[];
}

export interface ServerEntry {
  name: string;
  ip: string;
  iconDataUrl?: string;
}

export interface ServerPingResult {
  ip: string;
  online: boolean;
  latencyMs?: number;
  playersOnline?: number;
  playersMax?: number;
  versionName?: string;
  motd?: string;
  iconDataUrl?: string;
}

export interface ScreenshotInfo {
  fileName: string;
  size: number;
  modified: string;
  dataUrl: string;
}

export interface ModGalleryItem {
  url: string;
  title?: string;
  description?: string;
}

export interface ModProjectDetails {
  id: string;
  provider: ModProvider;
  projectType: ModrinthProjectType;
  title: string;
  slug?: string;
  author?: string;
  summary: string;
  body: string;
  bodyFormat: "markdown" | "html";
  iconUrl?: string;
  downloads?: number;
  follows?: number;
  datePublished?: string;
  dateModified?: string;
  license?: string;
  categories: string[];
  gameVersions: string[];
  loaders: string[];
  gallery: ModGalleryItem[];
  websiteUrl?: string;
  sourceUrl?: string;
  issuesUrl?: string;
  wikiUrl?: string;
  discordUrl?: string;
  distributionBlocked?: boolean;
}
