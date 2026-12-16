import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

if (process.env.GITHUB_ACTIONS !== 'true') {
  process.exit(0);
}

const rootDir = process.cwd();
const androidDir = path.join(rootDir, 'android');
if (!fs.existsSync(androidDir)) {
  console.log('No android/ directory found, skipping APK build.');
  process.exit(0);
}

const sdkDir =
  process.env.ANDROID_HOME ||
  process.env.ANDROID_SDK_ROOT ||
  '/usr/local/lib/android/sdk';

if (!fs.existsSync(sdkDir)) {
  throw new Error(`Android SDK not found at ${sdkDir}`);
}

console.log(`Using Android SDK: ${sdkDir}`);
fs.writeFileSync(path.join(androidDir, 'local.properties'), `sdk.dir=${sdkDir}\n`);

const gradleHome = '/tmp/gradle-8.5';
const gradleBin = path.join(gradleHome, 'bin', 'gradle');
if (!fs.existsSync(gradleBin)) {
  console.log('Downloading Gradle 8.5...');
  execSync(
    'curl -fsSL https://services.gradle.org/distributions/gradle-8.5-bin.zip -o /tmp/gradle-8.5-bin.zip && unzip -q -o /tmp/gradle-8.5-bin.zip -d /tmp && rm -f /tmp/gradle-8.5-bin.zip',
    { stdio: 'inherit' }
  );
}

const env = { ...process.env, ANDROID_HOME: sdkDir, ANDROID_SDK_ROOT: sdkDir };
const jvmRoot = '/usr/lib/jvm';
const preferredJdks = [
  '/usr/lib/jvm/temurin-17-jdk-amd64',
  '/usr/lib/jvm/java-17-openjdk-amd64',
  '/usr/lib/jvm/zulu-17-azure-amd64',
];
let selectedJdk = preferredJdks.find((p) => fs.existsSync(path.join(p, 'bin', 'javac')));
if (!selectedJdk && fs.existsSync(jvmRoot)) {
  const entries = fs.readdirSync(jvmRoot).filter((d) => d.includes('17'));
  for (const d of entries) {
    const candidate = path.join(jvmRoot, d);
    if (fs.existsSync(path.join(candidate, 'bin', 'javac'))) {
      selectedJdk = candidate;
      break;
    }
  }
}
if (selectedJdk) {
  env.JAVA_HOME = selectedJdk;
  env.PATH = `${env.JAVA_HOME}/bin:${env.PATH}`;
  console.log(`Using JAVA_HOME: ${env.JAVA_HOME}`);
}

const licensesDir = path.join(sdkDir, 'licenses');
fs.mkdirSync(licensesDir, { recursive: true });
const sdkLicenseFile = path.join(licensesDir, 'android-sdk-license');
if (!fs.existsSync(sdkLicenseFile)) {
  fs.writeFileSync(
    sdkLicenseFile,
    '\n8933bad161af4178b1185d1a37fbf41ea5269c55\nd56f5187479451eabf01fb78af6dfcb131a6481e\n24333f8a63b6825ea9c5514f83c2829b004d1fee\n'
  );
}
const sdkPreviewLicenseFile = path.join(licensesDir, 'android-sdk-preview-license');
if (!fs.existsSync(sdkPreviewLicenseFile)) {
  fs.writeFileSync(sdkPreviewLicenseFile, '\n84831b9409646a918e30573bab4c9c91346d8abd\n');
}
if (!fs.existsSync(path.join(sdkDir, 'platforms', 'android-34'))) {
  const sdkManagerCandidates = [
    path.join(sdkDir, 'cmdline-tools', 'latest', 'bin', 'sdkmanager'),
    path.join(sdkDir, 'tools', 'bin', 'sdkmanager'),
  ];
  const sdkManagerBin = sdkManagerCandidates.find((p) => fs.existsSync(p));
  if (sdkManagerBin) {
    console.log('Installing missing Android SDK platform android-34...');
    try {
      execSync(`yes | "${sdkManagerBin}" --sdk_root="${sdkDir}" "platforms;android-34"`, {
        env,
        stdio: 'inherit',
        shell: '/bin/bash',
      });
    } catch (e) {
      console.warn('sdkmanager platforms;android-34 warning:', e?.message || e);
    }
  }
}

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
};

const runGradleAssembleRelease = (projectCwd, label) => {
  const attempts = [
    `${gradleBin} assembleRelease --no-daemon --stacktrace --console=plain`,
    `${gradleBin} assembleRelease --no-daemon --refresh-dependencies --stacktrace --console=plain`,
    `${gradleBin} assembleRelease --no-daemon --rerun-tasks --refresh-dependencies --stacktrace --console=plain`,
  ];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    try {
      execSync(attempts[i], { cwd: projectCwd, env, stdio: 'inherit' });
      return;
    } catch (err) {
      lastErr = err;
      if (i < attempts.length - 1) {
        const waitMs = (i + 1) * 4000;
        console.warn(`[CI] ${label} Gradle build attempt ${i + 1}/${attempts.length} failed. Waiting ${waitMs}ms...`);
        sleepSync(waitMs);
      }
    }
  }
  throw lastErr;
};

const buildToolsBase = path.join(sdkDir, 'build-tools');
const buildToolsVersions = fs
  .readdirSync(buildToolsBase)
  .filter((v) => /^\d+/.test(v))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

if (buildToolsVersions.length === 0) {
  throw new Error(`No Android build-tools found under ${buildToolsBase}`);
}

const latestBuildTools = path.join(buildToolsBase, buildToolsVersions[buildToolsVersions.length - 1]);
const zipalignBin = path.join(latestBuildTools, 'zipalign');
const apksignerBin = path.join(latestBuildTools, 'apksigner');
const aapt2Bin = path.join(latestBuildTools, 'aapt2');
console.log(`Using build-tools: ${latestBuildTools}`);

const keystoresDir = path.join(androidDir, 'keystores');
const msgKeyPk8 = path.join(keystoresDir, 'cbemsg.pk8');
const msgCertPem = path.join(keystoresDir, 'cbemsg.pem');
const usePermanentMsgKey = fs.existsSync(msgKeyPk8) && fs.existsSync(msgCertPem);

const keystorePath = '/tmp/cbemsg-release.jks';
if (!usePermanentMsgKey && !fs.existsSync(keystorePath)) {
  execSync(
    `keytool -genkeypair -v -keystore "${keystorePath}" -alias cbemsg -keyalg RSA -keysize 2048 -validity 10000 -storepass cbemsg123 -keypass cbemsg123 -dname "CN=CBEMessagesAlt, OU=Mobile, O=CBEBirr, L=AddisAbaba, C=ET"`,
    { env, stdio: 'inherit' }
  );
}

console.log('[CI] Building release CBEMessages & SamsungMessages APK with Gradle 8.5...');
runGradleAssembleRelease(androidDir, 'CBEMessages');

const releaseDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release');
const unsignedApk = path.join(releaseDir, 'app-release-unsigned.apk');
const signedGradleApk = path.join(releaseDir, 'app-release.apk');
const inputApk = fs.existsSync(unsignedApk) ? unsignedApk : signedGradleApk;

if (!fs.existsSync(inputApk)) {
  throw new Error(`Release APK output not found in ${releaseDir}`);
}

const alignedApk = '/tmp/cbemsg-aligned.apk';
const signedOutApk = path.join(rootDir, 'public', 'SamsungMessages.apk');
const cbeOutApk = path.join(rootDir, 'public', 'CBEMessages.apk');

execSync(`"${zipalignBin}" -f -p 4 "${inputApk}" "${alignedApk}"`, { env, stdio: 'inherit' });
const msgSignArgs = usePermanentMsgKey
  ? `--key "${msgKeyPk8}" --cert "${msgCertPem}"`
  : `--ks "${keystorePath}" --ks-pass pass:cbemsg123 --key-pass pass:cbemsg123 --ks-key-alias cbemsg`;
execSync(
  `"${apksignerBin}" sign ${msgSignArgs} --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true --out "${signedOutApk}" "${alignedApk}"`,
  { env, stdio: 'inherit' }
);
execSync(`"${apksignerBin}" verify --print-certs "${signedOutApk}"`, { env, stdio: 'inherit' });
fs.copyFileSync(signedOutApk, cbeOutApk);
fs.rmSync(alignedApk, { force: true });
console.log('Successfully compiled and signed SamsungMessages.apk and CBEMessages.apk!');

const readApkVersionMeta = (apkFile, fallbackCode, fallbackName) => {
  if (!fs.existsSync(apkFile) || !fs.existsSync(aapt2Bin)) {
    return { versionCode: fallbackCode, versionName: fallbackName };
  }
  try {
    const out = execFileSync(aapt2Bin, ['dump', 'badging', apkFile], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const codeMatch = out.match(/versionCode='(\d+)'/);
    const nameMatch = out.match(/versionName='([^']+)'/);
    const parsedCode = codeMatch ? Number.parseInt(codeMatch[1], 10) : NaN;
    return {
      versionCode: Number.isFinite(parsedCode) && parsedCode > 0 ? parsedCode : fallbackCode,
      versionName: nameMatch && nameMatch[1] ? nameMatch[1] : fallbackName,
    };
  } catch {
    return { versionCode: fallbackCode, versionName: fallbackName };
  }
};

const apkVersionPath = path.join(rootDir, 'public', 'apk-version.json');
const ciRunNumMeta = Number.parseInt(process.env.GITHUB_RUN_NUMBER || '', 10);
const versionCodeMeta = Number.isFinite(ciRunNumMeta) ? ciRunNumMeta + 1000 : 1005;
const msgVersionNameFallback = Number.isFinite(ciRunNumMeta) ? `1.2.${ciRunNumMeta + 90}` : '1.2.95';
const msgMetaInfo = readApkVersionMeta(cbeOutApk, versionCodeMeta, msgVersionNameFallback);

const msgBuf = fs.existsSync(cbeOutApk) ? fs.readFileSync(cbeOutApk) : null;
const msgApkSha256 = msgBuf ? crypto.createHash('sha256').update(msgBuf).digest('hex') : '';

let prevMeta = null;
try {
  if (fs.existsSync(apkVersionPath)) prevMeta = JSON.parse(fs.readFileSync(apkVersionPath, 'utf8'));
} catch {}
const prevRunNum = prevMeta && typeof prevMeta.runNumber === 'number' ? prevMeta.runNumber : null;
const nextRunNum = Number.isFinite(ciRunNumMeta) ? ciRunNumMeta : prevRunNum;
const previousRunNumber =
  nextRunNum !== null
    ? prevRunNum !== null && prevRunNum !== nextRunNum
      ? prevRunNum
      : typeof prevMeta?.previousRunNumber === 'number'
      ? prevMeta.previousRunNumber
      : nextRunNum > 1
      ? nextRunNum - 1
      : null
    : null;
const ciCommitSha = (process.env.GITHUB_SHA || '').slice(0, 12);

const versionMeta = {
  msgVersionCode: msgMetaInfo.versionCode,
  msgVersionName: msgMetaInfo.versionName,
  msgApkSha256,
  msgApkSize: msgBuf ? msgBuf.length : 0,
  previousRunNumber,
  runNumber: nextRunNum,
  ...(ciCommitSha ? { commitSha: ciCommitSha } : {}),
  updatedAt: new Date().toISOString(),
};
fs.writeFileSync(apkVersionPath, JSON.stringify(versionMeta, null, 2) + '\n', 'utf8');
console.log('Wrote public/apk-version.json:', JSON.stringify(versionMeta));
