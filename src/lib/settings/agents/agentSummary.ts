import {
  describeChain,
  findAgentOverride,
  modelAvailability,
  resolveDefaultModel,
} from '../../agentModels';
import type {
  AgentConfig,
  AgentSettings,
  FavoriteModel,
  ModelOptionsResponse,
} from '../../types';
import { chainSource, type HostChainView } from './hostChain';
import { delegationSource, type HostDelegationView } from './hostDelegation';
import { computerUseSource, type HostToolRoutesView } from './hostToolRoutes';

export interface AgentListRowSummary {
  /** Effective default model to display on the right of the list row (null -> gateway default). */
  model: FavoriteModel | null;
  /** Number of model settings customized specifically for this agent in Iris. */
  changeCount: number;
  /** Highest-priority warning/problem badge, or null when healthy. */
  problem: string | null;
}

/**
 * Summarize one agent for the Settings → Agents list: its effective default model,
 * how many settings differ from Models, and any warning or gateway drift.
 */
export function summarizeAgentRow(input: {
  agent: AgentConfig;
  settings: AgentSettings;
  options: ModelOptionsResponse | null;
  loading: boolean;
  loadError: string | null;
  hostChain: HostChainView;
  hostDelegation: HostDelegationView;
  hostToolRoutes: HostToolRoutesView;
  showComputerUse: boolean;
}): AgentListRowSummary {
  const {
    agent,
    settings,
    options,
    loading,
    loadError,
    hostChain,
    hostDelegation,
    hostToolRoutes,
    showComputerUse,
  } = input;

  const override = findAgentOverride(settings, agent);
  const resolved = resolveDefaultModel(settings, agent, options);
  const model = resolved.model ?? resolved.hostDefault ?? override?.defaultModel ?? settings.global.defaultModel ?? null;

  const fbSource = chainSource(settings, agent, options, hostChain);
  const subSource = delegationSource(settings, agent, options, hostDelegation);
  const cuSource = showComputerUse
    ? computerUseSource(settings, agent, options, hostToolRoutes)
    : null;

  let changeCount = 0;
  if (override?.defaultModel) changeCount += 1;
  if (fbSource === 'agent' || (fbSource === null && override?.fallbackModels != null)) changeCount += 1;
  if (subSource === 'agent' || (subSource === null && override?.subagentModel != null)) changeCount += 1;
  if (
    showComputerUse &&
    (cuSource === 'agent' || (cuSource === null && override?.computerUse != null))
  ) {
    changeCount += 1;
  }

  let problem: string | null = null;
  if (!loading && loadError) {
    problem = 'Unavailable';
  } else if (hostChain.pushError || hostDelegation.pushError || hostToolRoutes.pushError) {
    problem = 'Update failed';
  } else if (resolved.candidates.some((c) => c.availability === 'missing')) {
    problem = 'Model missing';
  } else if (
    hostChain.status === 'ready' &&
    describeChain(hostChain.chain, resolved.model ?? resolved.hostDefault, options).some(
      (entry) => entry.state === 'missing',
    )
  ) {
    problem = 'Fallback missing';
  } else if (
    options &&
    ((override?.subagentModel?.model && modelAvailability(options, override.subagentModel.model) === 'missing') ||
      (!override?.subagentModel &&
        settings.global.subagentModel?.model &&
        modelAvailability(options, settings.global.subagentModel.model) === 'missing') ||
      (hostDelegation.status === 'ready' &&
        hostDelegation.defaults.model &&
        modelAvailability(options, hostDelegation.defaults.model) === 'missing'))
  ) {
    problem = 'Sub-agent missing';
  } else if (
    showComputerUse &&
    options &&
    ((override?.computerUse?.enabled &&
      override.computerUse.model &&
      modelAvailability(options, override.computerUse.model) === 'missing') ||
      (!override?.computerUse &&
        settings.global.computerUse?.enabled &&
        settings.global.computerUse.model &&
        modelAvailability(options, settings.global.computerUse.model) === 'missing'))
  ) {
    problem = 'Model missing';
  } else if (
    fbSource === 'host' ||
    subSource === 'host' ||
    (showComputerUse && cuSource === 'host')
  ) {
    problem = 'Set on gateway';
  }

  return { model, changeCount, problem };
}
