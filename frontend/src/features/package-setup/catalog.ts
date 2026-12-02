// Presets reconciled from the supplied PDF and user-provided configurations.
// They describe connection settings, not verified carrier billing or speed policies.
export interface PackagePreset {
  id: string;
  name: string;
  network: string;
  port: number;
  names: string[];
  transport: 'tcp' | 'xhttp';
  note?: string;
}
export const PACKAGE_PRESETS: PackagePreset[] = [
  {
    id: 'dialog-zoom-724',
    name: 'Dialog Zoom Router 724',
    network: 'Dialog',
    port: 443,
    names: ['aka.ms'],
    transport: 'tcp',
  },
  {
    id: 'dialog-zoom-298',
    name: 'Dialog Zoom Router 298',
    network: 'Dialog',
    port: 443,
    names: ['aka.ms'],
    transport: 'tcp',
  },
  {
    id: 'dialog-zoom-224',
    name: 'Dialog Zoom SIM 224',
    network: 'Dialog',
    port: 443,
    names: ['aka.ms'],
    transport: 'tcp',
    note: 'PDF states a 2 Mbps carrier speed limit; this wizard does not enforce it.',
  },
  {
    id: 'slt-zoom',
    name: 'SLT Router / Fiber Zoom 195 / 490',
    network: 'SLT',
    port: 443,
    names: ['zoom.us'],
    transport: 'tcp',
  },
  {
    id: 'slt-netflix',
    name: 'SLT Router / Fiber Netflix 1990',
    network: 'SLT',
    port: 443,
    names: ['netflix.com', 'fast.com'],
    transport: 'tcp',
  },
  {
    id: 'dialog-social',
    name: 'Dialog Social 547 / 488 / 247',
    network: 'Dialog',
    port: 443,
    names: ['web.whatsapp.com'],
    transport: 'tcp',
  },
  {
    id: 'dialog-tiktok',
    name: 'Dialog TikTok 297 / 997',
    network: 'Dialog',
    port: 443,
    names: ['api.tiktokv.com'],
    transport: 'tcp',
  },
  {
    id: 'airtel-tiktok',
    name: 'Airtel TikTok 297 / 997 / 277',
    network: 'Airtel',
    port: 443,
    names: ['tiktok.com'],
    transport: 'tcp',
  },
  {
    id: 'airtel-youtube',
    name: 'Airtel YouTube 260',
    network: 'Airtel',
    port: 2053,
    names: ['m.youtube.com'],
    transport: 'tcp',
  },
  {
    id: 'airtel-social',
    name: 'Airtel Social 498',
    network: 'Airtel',
    port: 443,
    names: ['web.whatsapp.com', 'facebook.com', 'fbcdn.com'],
    transport: 'tcp',
  },
  {
    id: 'airtel-social-135',
    name: 'Airtel Social 135',
    network: 'Airtel',
    port: 443,
    names: ['whatsapp.net'],
    transport: 'tcp',
    note: 'User-supplied configuration; carrier compatibility is not yet verified.',
  },
  {
    id: 'hutch-all-social',
    name: 'Hutch All Social',
    network: 'Hutch',
    port: 443,
    names: ['t.me'],
    transport: 'tcp',
    note: 'User-supplied configuration; carrier compatibility is not yet verified.',
  },
  {
    id: 'mobitel-zoom',
    name: 'Mobitel Zoom 222',
    network: 'Mobitel',
    port: 2096,
    names: ['news.zoom.us'],
    transport: 'tcp',
  },
  {
    id: 'slt-zoom-235',
    name: 'SLT Router / Fiber Zoom 235',
    network: 'SLT',
    port: 8080,
    names: ['support.zoom.us'],
    transport: 'tcp',
  },
  {
    id: 'airtel-zoom',
    name: 'Airtel Zoom 215',
    network: 'Airtel',
    port: 8080,
    names: ['support.zoom.us'],
    transport: 'tcp',
  },
  {
    id: 'hutch-zoom',
    name: 'Hutch Zoom 224',
    network: 'Hutch',
    port: 8080,
    names: ['support.zoom.us'],
    transport: 'tcp',
    note: 'PDF notes that package reload/activation may be required.',
  },
  {
    id: 'dialog-social-xhttp',
    name: 'Dialog Social 348 - 20 GB',
    network: 'Dialog',
    port: 80,
    names: ['wom.co'],
    transport: 'xhttp',
    note: 'Plain HTTP Host routing, not TLS SNI. PDF requires admin preparation. Explicit opt-in and Xray-compatible clients are required.',
  },
];
