import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Select, SelectItem } from "@/components/ui/select";
import {
  describeVoiceMediaError,
  discoverVoiceMicrophones,
  listVoiceMicrophones,
  type VoiceMicrophoneDevice,
} from "@/features/rooms/voice-control/microphone-devices";
import { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import {
  deviceStorageKey,
  readDeviceBinding,
  removeStorage,
  writeStorage,
} from "@/features/rooms/voice-control/voice-control-storage";
import { SettingRow } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsMessages as m } from "./voice-settings.messages";

const SYSTEM_DEFAULT_DEVICE_VALUE = "__system_default__";

export function MicrophoneInputRow({ tenantId }: { tenantId: string }) {
  const t = useT();
  const voiceControl = useOptionalVoiceControl();

  const [localDevices, setLocalDevices] = useState<VoiceMicrophoneDevice[]>([]);
  const [storedDeviceId, setStoredDeviceId] = useState<string>(
    () => readDeviceBinding(tenantId)?.deviceId ?? "",
  );
  const [permissionNeeded, setPermissionNeeded] = useState(false);
  const [grantingAccess, setGrantingAccess] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const selectSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const devices = voiceControl?.devices.length
    ? voiceControl.devices
    : localDevices;
  const selectedDeviceId =
    voiceControl?.boundDevice?.deviceId ||
    voiceControl?.selectedDeviceId ||
    storedDeviceId;

  const refreshDeviceList = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    if (!navigator.mediaDevices?.enumerateDevices) {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setLocalDevices([]);
      }
      return;
    }
    try {
      const raw = await navigator.mediaDevices.enumerateDevices();
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      const audioInputs = raw.filter((device) => device.kind === "audioinput");
      const hasLabeled = audioInputs.some(
        (device) =>
          Boolean(device.deviceId) &&
          device.deviceId !== "default" &&
          device.deviceId !== "communications" &&
          device.label.trim() !== "",
      );
      if (!hasLabeled) {
        setPermissionNeeded(true);
        setLocalDevices([]);
        return;
      }
      setPermissionNeeded(false);
      const listed = await listVoiceMicrophones(navigator.mediaDevices);
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      setLocalDevices(listed);
    } catch {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setLocalDevices([]);
      }
    }
  }, []);

  useEffect(() => {
    void refreshDeviceList();
    if (!navigator.mediaDevices?.addEventListener) return;
    const onChange = () => {
      void refreshDeviceList();
    };
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () =>
      navigator.mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshDeviceList]);

  async function handleGrantAccess() {
    const seq = ++refreshSeqRef.current;
    setDeviceError(null);
    setGrantingAccess(true);
    try {
      if (voiceControl?.discoverDevices) {
        const discovered = await voiceControl.discoverDevices();
        if (!mountedRef.current || seq !== refreshSeqRef.current) return;
        setLocalDevices(discovered);
      } else {
        const result = await discoverVoiceMicrophones({
          preferredDeviceId: selectedDeviceId || undefined,
        });
        if (!mountedRef.current || seq !== refreshSeqRef.current) return;
        setLocalDevices(result.devices);
      }
      setPermissionNeeded(false);
    } catch (cause) {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setDeviceError(describeVoiceMediaError(cause));
      }
    } finally {
      if (mountedRef.current) {
        setGrantingAccess(false);
      }
    }
  }

  async function handleSelectDevice(nextValue: string) {
    const seq = ++selectSeqRef.current;
    setDeviceError(null);
    if (nextValue === SYSTEM_DEFAULT_DEVICE_VALUE) {
      setStoredDeviceId("");
      removeStorage(deviceStorageKey(tenantId));
      await voiceControl?.clearDeviceBinding?.().catch(() => undefined);
      return;
    }
    const chosen = devices.find((item) => item.deviceId === nextValue);
    if (!chosen) return;
    if (voiceControl?.selectDevice) {
      try {
        await voiceControl.selectDevice(chosen.deviceId, { manual: true });
        if (!mountedRef.current || seq !== selectSeqRef.current) return;
        setStoredDeviceId(chosen.deviceId);
        setDeviceError(null);
      } catch (cause) {
        if (!mountedRef.current || seq !== selectSeqRef.current) return;
        setDeviceError(describeVoiceMediaError(cause));
      }
    } else {
      setStoredDeviceId(chosen.deviceId);
      writeStorage(
        deviceStorageKey(tenantId),
        JSON.stringify({ ...chosen, manual: true }),
      );
    }
  }

  const selectValue =
    selectedDeviceId &&
    devices.some((device) => device.deviceId === selectedDeviceId)
      ? selectedDeviceId
      : SYSTEM_DEFAULT_DEVICE_VALUE;

  return (
    <SettingRow
      footer={
        deviceError ? (
          <div className="mt-2.5">
            <FormFeedback tone="danger">{deviceError}</FormFeedback>
          </div>
        ) : null
      }
      label={t(m.inputLabel)}
    >
      {permissionNeeded && devices.length === 0 ? (
        <Button
          data-voice-risk="confirm"
          loading={grantingAccess}
          onClick={() => void handleGrantAccess()}
          size="compact"
          tone="subtle"
        >
          {t(m.inputGrantAccess)}
        </Button>
      ) : (
        <div className="min-w-0 sm:max-w-64">
          <Select
            align="right"
            aria-label={t(m.inputLabel)}
            variant="pill"
            onValueChange={(value) => void handleSelectDevice(value)}
            value={selectValue}
          >
            <SelectItem value={SYSTEM_DEFAULT_DEVICE_VALUE}>
              {t(m.inputSystemDefault)}
            </SelectItem>
            {devices.map((device) => (
              <SelectItem key={device.deviceId} value={device.deviceId}>
                {device.label}
              </SelectItem>
            ))}
          </Select>
        </div>
      )}
    </SettingRow>
  );
}
