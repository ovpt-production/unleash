// SPDX-License-Identifier: Apache-2.0
/**
 * LEV-09 (CROSS-L03): Contextual AI-Guard deep-link CTA component.
 * Resolves the exact AI-Guard target route via ovptSuiteContext.ts with &return=<location.href>
 * and never hardcodes any URL or domain.
 */

import { ExternalLink, ShieldAlert } from "lucide-react";
import { useI18n } from "../../i18n";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import {
  buildAiGuardBlockDeepLink,
  resolveOvptSuiteContext,
  type AiGuardBlockKind,
} from "./ovptSuiteContext";

const LABEL_KEY_BY_KIND: Readonly<Record<AiGuardBlockKind, string>> = {
  egress: "m321.aiguard.ctaEgress",
  approval: "m321.aiguard.ctaApproval",
  model: "m321.aiguard.ctaModel",
  quota: "m321.aiguard.ctaQuota",
  secret: "m321.aiguard.ctaSecret",
  simulate: "m321.aiguard.ctaSimulate",
  kill: "m321.aiguard.ctaKill",
  confined: "m321.aiguard.ctaConfined",
};

export function inferAiGuardBlockKind(message: string | null | undefined): AiGuardBlockKind | null {
  if (!message) return null;
  const lower = message.toLowerCase();
  if (/(egress|network|réseau|reseau|domain|domaine|firewall|proxy|blocked_host)/i.test(lower)) {
    return "egress";
  }
  if (
    /(approval|approbation|validation humaine|awaiting_approval|approval_required)/i.test(lower)
  ) {
    return "approval";
  }
  if (/(quota|budget|plafond|rate_limit|credit|credits|exceeded)/i.test(lower)) {
    return "quota";
  }
  if (/(secret|vault|coffre|credential|api_key|write_only)/i.test(lower)) {
    return "secret";
  }
  if (/(model|modèle|modele|provider|fournisseur|c14|locked|verrouill)/i.test(lower)) {
    return "model";
  }
  return null;
}

export function extractDomainFromErrorText(message: string | null | undefined): string | null {
  if (!message) return null;
  const match = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,63})+)\b/i.exec(message);
  return match?.[1] ?? null;
}

export function AiGuardBlockCta({
  kind,
  workspaceId,
  domain,
  inspect,
  query,
  aiGuardBaseOverride,
  compact = false,
  className,
  testId,
}: {
  readonly kind: AiGuardBlockKind;
  readonly workspaceId?: string | null;
  readonly domain?: string | null;
  readonly inspect?: string | null;
  readonly query?: string | null;
  readonly aiGuardBaseOverride?: string | null;
  readonly compact?: boolean;
  readonly className?: string;
  readonly testId?: string;
}) {
  const { t, locale } = useI18n();
  const runtime = useRuntimeContext();

  const persistentOrigin = (() => {
    const raw = runtime.persistentWorkspace?.return_url;
    if (!raw) return null;
    try {
      return new URL(raw).origin;
    } catch {
      return null;
    }
  })();

  const resolvedOverride =
    aiGuardBaseOverride ??
    runtime.remoteSession?.ai_guard_providers_url?.replace(/\/providers\/?$/, "") ??
    persistentOrigin ??
    null;

  const suiteCtx = resolveOvptSuiteContext({
    currentApp: "unleash",
    ...(resolvedOverride ? { overrides: { "ai-guard": resolvedOverride } } : {}),
  });

  const effectiveWorkspaceId =
    workspaceId ??
    runtime.persistentWorkspace?.workspace_id ??
    runtime.dataWorkspaceScope?.slug ??
    null;

  const href = buildAiGuardBlockDeepLink(suiteCtx, {
    kind,
    aiGuardBaseOverride: resolvedOverride,
    workspaceId: effectiveWorkspaceId,
    domain: domain ?? null,
    inspect: inspect ?? null,
    query: query ?? null,
    lang: locale,
  });

  if (!href) {
    return null;
  }

  return (
    <a
      href={href}
      rel="noopener noreferrer"
      className={
        className ??
        (compact
          ? "control-button aiguard-block-cta aiguard-block-cta-compact"
          : "control-button aiguard-block-cta")
      }
      data-testid={testId ?? `aiguard-block-cta-${kind}`}
      data-aiguard-kind={kind}
    >
      <ShieldAlert size={14} strokeWidth={1.9} aria-hidden="true" />
      <span>{t(LABEL_KEY_BY_KIND[kind])}</span>
      <ExternalLink size={12} strokeWidth={1.9} aria-hidden="true" />
    </a>
  );
}
