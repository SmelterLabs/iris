import type {
  ChatWidthMode,
  GroupByDial,
  OrderByDial,
  OrderDirection,
  SessionDensity,
} from '../types';

/**
 * The preferences a settings section may read and change. These are fields of the `ui`
 * section of the Iris config file; nothing here is a secret.
 */
export interface SettingsUiState {
  chatWidth: ChatWidthMode;
  density: SessionDensity;
  groupBy: GroupByDial;
  orderBy: OrderByDial;
  orderDirection: OrderDirection;
  projectOrder: string[];
}

/** Read-only facts about the running app, shown by the About section. */
export interface SettingsAppInfo {
  appVersion: string;
  buildSha: string;
  buildDate: string;
  configPath: string;
}

/** Props every settings section component receives. */
export interface SettingsSectionProps {
  ui: SettingsUiState;
  app: SettingsAppInfo;
  /** Apply a change at once and persist it to the config file. */
  onUiChange: (patch: Partial<SettingsUiState>) => void;
}
