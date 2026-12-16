// Never include unmatched lines, addresses, hostnames, camera names or identifiers.
// Each output field is a constant or a bounded number with a known meaning.
export function supportReport(data: Buffer, received: number): Buffer {
  const text = data.toString('utf8').replaceAll('\0','');
  const lines = [
    'Reolink camera network diagnostics',
    'Received at ' + new Date(received).toISOString(),
    'Selected counters from one camera-run network test. Device times are relative to an unknown origin.'
  ];
  if (text.includes('board_info:[IPC_NT1NA45MP]')) lines.push('Hardware IPC_NT1NA45MP');
  const version = text.match(/\bv\d{1,2}\.\d{1,2}\.\d{1,2}\.\d{1,6}_\d{10}\b/);
  if (version) lines.push('Firmware ' + version[0]);

  const frames = /WRN:_NMR_VdoTrig_TrigAndWait\(\) \[VDOTRIG\]\[(\d{1,3})\] input frame idx = (\d{1,12}), size not enough, drop frame, time = (\d{1,20}) us/g;
  lines.push('', 'VDOTRIG warnings (size not enough, drop frame)', 'Device time (us) | Stream | Frame');
  let count = 0;
  for (const [,stream,frame,time] of text.matchAll(frames)) {
    if (++count <= 2000) lines.push([time,stream,frame].join(' | '));
  }
  lines.push('Matching warnings: ' + count + (count > 2000 ? ' (first 2000 shown)' : ''));

  lines.push('', 'Wireless counters (wlan0)', 'RX packets / errors / dropped | TX packets / errors / dropped');
  let samples = 0, remaining = 0, rx = '', tx = '';
  const pings: string[] = [];
  for (const [line] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    if (/^wlan0[ \t]+Link encap:/.test(line)) {
      remaining = 7;
      rx = tx = '';
    }
    if (remaining > 0 && samples < 100) {
      remaining--;
      const counters = line.match(/\b(RX|TX) packets:(\d{1,20}) errors:(\d{1,20}) dropped:(\d{1,20})\b/);
      if (counters) {
        const values = counters.slice(2).join(' / ');
        if (counters[1] === 'RX') rx = values;
        else tx = values;
      }
      if (rx && tx) {
        lines.push(rx + ' | ' + tx);
        samples++;
        remaining = 0;
      }
    }
    if (pings.length >= 100) continue;
    const ping = line.match(/^(\d{1,6}) packets transmitted, (\d{1,6}) (?:packets )?received, (\d{1,3})% packet loss\b/);
    if (ping) pings.push(ping[1] + ' sent, ' + ping[2] + ' received, ' + ping[3] + '% packet loss');
    const rtt = line.match(/^round-trip min\/avg\/max = (\d{1,7}(?:\.\d{1,6})?)\/(\d{1,7}(?:\.\d{1,6})?)\/(\d{1,7}(?:\.\d{1,6})?) ms\b/);
    if (rtt) pings.push('Round-trip min / avg / max (ms) ' + rtt.slice(1).join(' / '));
  }
  if (!samples) lines.push('No matching samples.');
  else lines.push('Cumulative counters do not describe radio packet loss.');
  if (pings.length) lines.push('', 'Ping results (destinations omitted)', ...pings);
  if (text.includes('FAT-fs (mmcblk0p1): Volume was not properly unmounted.')) {
    lines.push('', 'FAT-fs warning: Volume was not properly unmounted.');
  }
  return Buffer.from(lines.join('\n') + '\n');
}
