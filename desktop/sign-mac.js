const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return;
  const bundle = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  // Sign locally so the modified Electron bundle can run on Apple Silicon. No Developer ID is needed.
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'inherit' });
};
