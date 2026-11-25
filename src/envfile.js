// Writes keys into the .env file, keeping its comments and other settings.

import fs from 'node:fs';

export function updateEnvFile(file, templateFile, values) {
  let text = '';
  if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
  else if (templateFile && fs.existsSync(templateFile)) text = fs.readFileSync(templateFile, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  for (const [key, raw] of Object.entries(values)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`Bad setting name ${key}`);
    const value = String(raw ?? '').trim();
    if (/[\r\n]/.test(value)) throw new Error(`${key} can't contain line breaks`);
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(text)) text = text.replace(re, () => line);
    else text = `${text}${text && !text.endsWith('\n') ? eol : ''}${line}${eol}`;
  }
  fs.writeFileSync(file, text, { mode: 0o600 });
}
