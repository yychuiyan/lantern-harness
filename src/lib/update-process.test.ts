import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  installFailureDetail,
  packageManagerCommand,
  runPackageManagerSync,
} from '../../builtin/session/package-manager-process.mjs';

test('Windows 安装路径含空格和中文时通过 Node 运行 npm，参数不经过 cmd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-update-中文 space-'));
  try {
    const script = path.join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const invocation = packageManagerCommand('npm', ['i', '-g', 'lantern-harness@0.2.22'], {
      platform: 'win32',
      execPath: path.join(root, 'node.exe'),
    });
    assert.equal(invocation.shell, false);
    const result = spawnSync(process.execPath, invocation.args, { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), ['i', '-g', 'lantern-harness@0.2.22']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('安装启动失败保留 ENOENT，本轮日志尾部不混入旧错误', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-update-detail-'));
  try {
    const file = path.join(root, 'server.log');
    fs.writeFileSync(file, 'previous secret error\n');
    const start = fs.statSync(file).size;
    fs.appendFileSync(file, '\u001b[31mnpm error code EPERM\u001b[0m\nnpm error 文件被占用\n');
    const result = runPackageManagerSync(path.join(root, 'does-not-exist'), [], {
      encoding: 'utf8',
    });
    const detail = installFailureDetail(result, file, start);
    assert.match(detail, /ENOENT/);
    assert.match(detail, /EPERM/);
    assert.match(detail, /文件被占用/);
    assert.ok(!detail.includes('previous secret'));
    assert.ok(!detail.includes('\u001b'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  '无终端的页面更新失败时，真实子进程输出落日志并回填状态',
  {
    skip: process.platform === 'win32' ? 'PATH 桩只用于 Unix；Windows npm 调用由上例验证' : false,
  },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-update-cli-'));
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      const writeCommand = (name: string, body: string) => {
        fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
      };
      writeCommand('pnpm', 'process.exit(1);');
      writeCommand(
        'npm',
        `const fs=require('fs'), path=require('path'), crypto=require('crypto');
const args=process.argv.slice(2);
if(args[0]==='pack') {
  const version=String(args[1].split('@').at(-1));
  const destination=args[args.indexOf('--pack-destination')+1];
  const filename='lantern-harness-'+version+'.tgz';
  const data=Buffer.from('tarball');
  fs.writeFileSync(path.join(destination,filename),data);
  process.stdout.write(JSON.stringify([{filename,version,size:data.length,integrity:'sha512-'+crypto.createHash('sha512').update(data).digest('base64'),shasum:crypto.createHash('sha1').update(data).digest('hex')}]));
  process.exit(0);
}
if(args[0]==='i') { console.error('npm error code EPERM'); console.error('npm error rename D:\\\\应用 数据\\\\lantern-harness'); process.exit(17); }`,
      );
      const result = spawnSync(process.execPath, ['cli/lantern.mjs', 'update', '0.0.0-test'], {
        cwd: process.cwd(),
        stdio: 'ignore',
        timeout: 20000,
        env: {
          ...process.env,
          PATH: bin + path.delimiter + process.env.PATH,
          XDG_CONFIG_HOME: root,
          APPDATA: root,
          LANTERN_UPDATE_FROM_UI: '1',
          HTTPS_PROXY: 'http://127.0.0.1:1',
        },
      });
      assert.equal(result.status, 17, result.error?.message);
      const log = fs.readFileSync(path.join(root, 'lantern-harness', 'logs', 'server.log'), 'utf8');
      assert.match(log, /npm error code EPERM/);
      const status = JSON.parse(
        fs.readFileSync(path.join(root, 'lantern-harness', 'update-status.json'), 'utf8'),
      );
      assert.equal(status.phase, 'failed');
      assert.match(status.error, /退出码 17/);
      assert.match(status.error, /npm error code EPERM/);
      assert.match(status.error, /应用 数据/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  '后台更新先下载并校验，确认成功后才停止安装；下载校验失败不会进入安装',
  {
    skip: process.platform === 'win32' ? 'PATH 桩只用于 Unix；Windows 安装调用由前例验证' : false,
  },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-update-background-'));
    try {
      const bin = path.join(root, 'bin');
      const events = path.join(root, 'events.txt');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'npm'),
        `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const args = process.argv.slice(2);
const events = ${JSON.stringify(events)};
if (args[0] === 'pack') {
  fs.appendFileSync(events, 'pack\\n');
  const version = String(args[1].split('@').at(-1));
  const destination = args[args.indexOf('--pack-destination') + 1];
  const filename = 'lantern-harness-' + version + '.tgz';
  const data = Buffer.from('tarball');
  fs.writeFileSync(path.join(destination, filename), data);
  process.stdout.write(JSON.stringify([{
    filename,
    version,
    size: data.length,
    integrity: 'sha512-' + crypto.createHash('sha512').update(data).digest('base64'),
    shasum: process.env.BAD_PACK === '1' ? 'bad-sha1' : crypto.createHash('sha1').update(data).digest('hex'),
  }]));
  process.exit(0);
}
if (args[0] === 'i' || args[0] === 'add') {
  fs.appendFileSync(events, 'install ' + args.at(-1) + '\\n');
  process.exit(0);
}
process.exit(2);
`,
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: bin,
        XDG_CONFIG_HOME: root,
        APPDATA: root,
        LANTERN_UPDATE_FROM_UI: '1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
      };
      const configRoot = path.join(root, 'lantern-harness');
      const statusPath = path.join(configRoot, 'update-status.json');

      const updated = spawnSync(process.execPath, ['cli/lantern.mjs', 'update', '0.3.0'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 20000,
        env,
      });
      assert.equal(updated.status, 0, updated.stderr || updated.stdout);
      const firstEvents = fs.readFileSync(events, 'utf8');
      assert.match(firstEvents, /^pack\r?\ninstall .*lantern-harness-0\.3\.0\.tgz\r?\n?$/);
      const done = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      assert.equal(done.phase, 'done');
      assert.equal(done.to, '0.3.0');

      const corrupted = spawnSync(process.execPath, ['cli/lantern.mjs', 'update', '0.3.0'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 20000,
        env: { ...env, BAD_PACK: '1' },
      });
      assert.notEqual(corrupted.status, 0);
      assert.match(corrupted.stderr, /SHA-1 校验失败/);
      assert.equal(
        fs
          .readFileSync(events, 'utf8')
          .split('\n')
          .filter((line) => line.startsWith('install ')).length,
        1,
      );
      assert.equal(JSON.parse(fs.readFileSync(statusPath, 'utf8')).phase, 'failed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
