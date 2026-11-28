export const accountRoles = ['viewer', 'user', 'admin'] as const;
export type AccountRole = typeof accountRoles[number];

export const aiClasses = ['person', 'vehicle', 'pet', 'face', 'package'] as const;
export type AiClass = typeof aiClasses[number];
export const recordingKinds = ['continuous', 'motion', 'person', 'vehicle', 'pet', 'face', 'package', 'doorbell'] as const;
export type RecordingKind = typeof recordingKinds[number];
export type RecordingSchedule = { enabled: boolean; schedules: Partial<Record<RecordingKind, string>> };
export type TimeLapse = { enabled: boolean; configured: boolean; interval_seconds?: number; format?: string; stream?: string; overwrite?: boolean };
export const settingsGroups = ['spotlight', 'leds', 'motion', 'ai', 'image', 'recording_schedule', 'time_lapse'] as const;
export type SettingsGroup = typeof settingsGroups[number];

export const permissions = [
  'view', 'events', 'media.live', 'capture', 'recordings.view', 'recordings.export', 'storage.format', 'audio.talk', 'device.firmware.read', 'device.firmware.update',
  'ptz.read', 'ptz.write', 'settings.spotlight.read', 'settings.spotlight.write',
  'settings.leds.read', 'settings.leds.write', 'settings.audio.read', 'settings.audio.write', 'settings.privacy.read', 'settings.privacy.write', 'settings.delivery.read', 'settings.delivery.write', 'settings.motion.read', 'settings.motion.write',
  'settings.ai.read', 'settings.ai.write', 'settings.image.read', 'settings.image.write',
  'settings.recording_schedule.read', 'settings.recording_schedule.write', 'settings.time_lapse.read', 'settings.time_lapse.write', 'settings.network.read', 'settings.network.write', 'settings.clock.read', 'settings.clock.write', 'settings.encoding.read', 'settings.encoding.write', 'alerts.read', 'alerts.write', 'device.rotate'
] as const;
export type Permission = typeof permissions[number];
export const viewerPermissions: readonly Permission[] = permissions.filter(permission => (
  ['view', 'events', 'media.live', 'capture', 'recordings.view', 'recordings.export'].includes(permission) || permission.endsWith('.read')
));

const viewer: Permission[] = ['view', 'events', 'media.live'];
const operator: Permission[] = [
  ...viewer, 'capture', 'recordings.view', 'recordings.export', 'audio.talk', 'ptz.read', 'ptz.write',
  'settings.spotlight.read', 'settings.spotlight.write', 'settings.leds.read', 'settings.leds.write',
  'settings.audio.read', 'settings.audio.write', 'settings.privacy.read', 'settings.privacy.write',
  'settings.delivery.read', 'settings.delivery.write', 'settings.motion.read', 'settings.time_lapse.read',
  'settings.network.read', 'settings.clock.read', 'alerts.read'
];
export const presets = {
  viewer,
  operator,
  'camera-admin': permissions.filter(item => !['audio.talk', 'recordings.export'].includes(item))
};
