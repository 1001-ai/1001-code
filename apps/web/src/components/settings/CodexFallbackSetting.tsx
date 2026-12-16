import { useAtomValue } from "@effect/atom-react";
import {
  codexFallbackId,
  isCodexAccount,
  isCodexFallbackTarget,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

export function CodexFallbackSetting({
  environmentId,
  instanceId,
  instance,
  provider,
  readOnly,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly provider: ServerProvider | undefined;
  readonly readOnly: boolean;
  readonly onChange: (config: Record<string, unknown> | undefined) => void;
}) {
  const gt = useGT();
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const { providerInstances } = useEnvironmentSettings(environmentId);
  const selected = codexFallbackId(instance);
  const source = isCodexAccount(provider, "chatgpt");
  if (!source && selected === undefined) return null;
  const targets = source
    ? providers.filter(
        (candidate) =>
          isCodexAccount(candidate, "apiKey") &&
          isCodexFallbackTarget(providerInstances, instanceId, candidate.instanceId),
      )
    : [];
  const title = gt`Fallback API-key provider`;
  const off = gt`Off`;
  const current = targets.find((target) => target.instanceId === selected);
  return (
    <SettingsRow
      title={title}
      description={gt`Automatically resume with pay-as-you-go API billing when you reach a ChatGPT usage limit or your workspace runs out of credits.`}
      control={
        <Select
          disabled={readOnly || (targets.length === 0 && selected === undefined)}
          value={typeof selected === "string" ? selected : ""}
          onValueChange={(id, details) => {
            // A provider refresh can temporarily remove the selected item from the menu.
            if (id === null || details.reason !== "item-press") return;
            const config: Record<string, unknown> =
              instance.config && typeof instance.config === "object" ? { ...instance.config } : {};
            if (id === "") delete config.fallbackInstanceId;
            else config.fallbackInstanceId = id;
            onChange(Object.keys(config).length ? config : undefined);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={title}>
            <SelectValue>
              {selected === undefined
                ? off
                : (current?.displayName ?? current?.instanceId ?? gt`Unavailable`)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="">{off}</SelectItem>
            {targets.map((target) => (
              <SelectItem key={target.instanceId} value={target.instanceId}>
                {target.displayName ?? target.instanceId}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
