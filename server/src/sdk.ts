import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** The package whose installed version the version guard judges. */
const SDK_PACKAGE = '@stellar/stellar-sdk';

/** Whether a parsed manifest is the SDK's own manifest, with a version. */
function isSdkManifest(value: unknown): value is { name: string; version: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    value.name === SDK_PACKAGE &&
    'version' in value &&
    typeof value.version === 'string'
  );
}

/**
 * The version of the Stellar SDK that this process loads.
 *
 * The package exports no `package.json`. The function therefore starts at the
 * entry file that Node resolves, and it moves up to the manifest that names
 * the package. A folder inside the package can hold a manifest with no name,
 * which only sets the module type, so the name decides.
 */
export function installedSdkVersion(): string {
  let folder = dirname(createRequire(import.meta.url).resolve(SDK_PACKAGE));
  for (;;) {
    const file = join(folder, 'package.json');
    if (existsSync(file)) {
      const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (isSdkManifest(manifest)) return manifest.version;
    }
    const parent = dirname(folder);
    if (parent === folder) {
      throw new Error(`no manifest of ${SDK_PACKAGE} sits above the file that Node resolves`);
    }
    folder = parent;
  }
}
