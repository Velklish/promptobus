import { fileURLToPath } from 'node:url';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import semver from 'semver';
import type { BuildIdentity } from './build-identity.js';

type Plugins = Awaited<ReturnType<BbPluginApi['sdk']['plugins']['list']>>['plugins'];
type Source = Awaited<ReturnType<BbPluginApi['sdk']['plugins']['getSource']>>;

function localInstallPath(requested: string): string | null {
  if (/^git:file:/i.test(requested)) {
    try {
      const url = new URL(requested.slice(4).replace(/@[^@]+$/, ''));
      const windows = url.hostname !== '' || /^\/[A-Za-z]:\//.test(url.pathname);
      const path = fileURLToPath(url, { windows });
      return windows ? path.replaceAll('\\', '/') : path;
    } catch {
      return null;
    }
  }
  if (requested.startsWith('path:')) requested = requested.slice(5);
  else if (/^git:(?:\/|[A-Za-z]:[\\/])/.test(requested)) requested = requested.slice(4).replace(/@[^@]+$/, '');
  else if (/^(?:git:|https?:\/\/|npm:|builtin:)/i.test(requested)) return null;
  return requested.replaceAll('\\', '/');
}

export function inspectInstallation(
  plugins: Plugins,
  sources: Record<string, Source | undefined>,
  identity: BuildIdentity | null,
) {
  const sdk = identity?.inputs.dependencies.find((dependency) => dependency.name === '@get-bb/plugin-sdk')?.version;
  const components = ['promptobus', 'promptobus-native-panel'].map((id) => {
    const plugin = plugins.find((plugin) => plugin.id === id),
      source = sources[id],
      issues: string[] = [];
    if (!plugin) issues.push('not-installed');
    else {
      if (plugin.status !== 'running') issues.push(`status:${plugin.status}`);
      if (plugin.version !== identity?.pluginVersion) issues.push('release-version-mismatch');
      if (!source?.requested.startsWith('git:') || !source.range || !source.resolvedTag)
        issues.push('release-tracking-source-required');
      if (source && source.resolvedTag !== `bb/v${plugin.version}`) issues.push('release-tag-mismatch');
      const sourcePath = source?.requested ?? plugin.rootDir;
      const localPath = source ? localInstallPath(source.requested) : plugin.rootDir.replaceAll('\\', '/');
      if (
        (localPath !== null && /(?:^|\/)(?:\.claude\/worktrees|\.promptobus-worktrees)(?:\/|$)/.test(localPath)) ||
        /[\\/](?:sandbox|tmp|var[\\/]folders)[\\/]/.test(sourcePath)
      )
        issues.push('disposable-install-source');
      const sdkRange = source?.engines.bbPluginSdk;
      const bundle = plugin.app.bundle;
      if (!sdk || !sdkRange || !semver.satisfies(sdk, sdkRange)) issues.push('sdk-version-mismatch');
      if (id === 'promptobus-native-panel' && !bundle) issues.push('app-bundle-missing');
      else if (bundle && (!bundle.compatible || !sdkRange || !semver.satisfies(bundle.sdkVersion, sdkRange)))
        issues.push('sdk-bundle-incompatible');
    }
    return {
      id,
      version: plugin?.version ?? null,
      source: source?.requested ?? null,
      resolved: source?.resolved ?? null,
      tag: source?.resolvedTag ?? null,
      bundleSdkVersion: plugin?.app.bundle?.sdkVersion ?? null,
      issues,
    };
  });
  return {
    status: identity && components.every((component) => component.issues.length === 0) ? 'complete' : 'incomplete',
    buildId: identity?.buildId ?? null,
    coreVersion: identity?.inputs.dependencies.find((dependency) => dependency.name === 'promptobus')?.version ?? null,
    sdkVersion: sdk ?? null,
    components,
  };
}
