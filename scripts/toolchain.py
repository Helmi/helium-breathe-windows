# Copyright 2025 The Helium Authors
# You can use, redistribute, and/or modify this source code under
# the terms of the GPL-3.0 license that can be found in the LICENSE file.

# Copyright (c) 2019 The ungoogled-chromium Authors. All rights reserved.
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.
"""Running build tools inside the Visual Studio environment."""

import ctypes
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from _common import ENCODING


def _get_vcvars_path(name='64'):
    """
    Returns the path to the corresponding vcvars*.bat path

    As of VS 2017, name can be one of: 32, 64, all, amd64_x86, x86_amd64
    """
    vswhere_exe = '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\vswhere.exe'
    result = subprocess.run(
        '"{}" -products * -prerelease -latest -property installationPath'.format(vswhere_exe),
        shell=True,
        check=True,
        stdout=subprocess.PIPE,
        universal_newlines=True)

    vcvars_path = Path(result.stdout.strip(), 'VC/Auxiliary/Build/vcvars{}.bat'.format(name))
    if not vcvars_path.exists():
        raise RuntimeError(
            'Could not find vcvars batch script in expected location: {}'.format(vcvars_path))

    return vcvars_path


def _interrupt(proc):
    # A second interrupt makes Siso exit before persisting its state.
    print('Sending one CTRL_BREAK; waiting for Siso checkpoint', flush=True)
    if not ctypes.windll.kernel32.GenerateConsoleCtrlEvent(1, proc.pid):
        raise ctypes.WinError()
    try:
        proc.wait(7 * 60)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise RuntimeError('Build did not stop gracefully; refusing checkpoint')


class _BuildOutput:
    """Drain continuously; hide successful warnings, not failures or summaries."""

    def __init__(self):
        self.lock = threading.Lock()
        self.last_report = time.monotonic()
        self.last_step = 0
        self.current_step = 0
        self.latest = 'Build is starting'

    def report(self, line=None, step=None):
        with self.lock:
            if line is not None:
                self.latest = line.rstrip()
                self.current_step = step
            now = time.monotonic()
            if now - self.last_report >= 120 or (step is not None and
                                                step - self.last_step >= 500):
                print(self.latest, flush=True)
                self.last_report = now
                self.last_step = self.current_step

    def drain(self, stream):
        progress = re.compile(r'^\[(\d+)/\d+\] .*? [SF] ')
        failure = re.compile(r'\bFAILED:|\b(?:fatal )?error(?::| [A-Z]+\d+:)',
                             re.IGNORECASE)
        # Warning blocks can be large. Spill them to disk rather than holding
        # them in runner memory; replay the entire block if an error appears.
        with tempfile.SpooledTemporaryFile(mode='w+', max_size=1024 * 1024,
                                           encoding=ENCODING) as pending:
            warning = False
            failed = False

            def flush_block():
                if not warning:
                    pending.seek(0)
                    for saved in pending:
                        print(saved, end='')
                    sys.stdout.flush()
                pending.seek(0)
                pending.truncate()

            for line in stream:
                if failed:
                    print(line, end='', flush=True)
                    continue
                if failure.search(line):
                    warning = False
                    flush_block()
                    print(line, end='', flush=True)
                    failed = True
                    continue
                match = progress.match(line)
                if match:
                    flush_block()
                    warning = False
                    self.report(line, int(match[1]))
                else:
                    warning = warning or 'warning:' in line.lower()
                    pending.write(line)
                    if warning and re.search(r'\d+ warnings? generated\.', line):
                        flush_block()
                        warning = False
            # Preserve the final summary even after an unterminated warning block.
            warning = False
            flush_block()


def run_build_process(*args, cwd=None, timeout=None):
    """
    Runs the command with the Visual Studio environment variables set.

    With a timeout, the build is interrupted when it expires and the script exits
    with status 42, which CI takes to mean that another stage should continue it.
    """
    cmd_input = [
        'call "%s" >nul' % _get_vcvars_path(),
        'set DEPOT_TOOLS_WIN_TOOLCHAIN=0',
        ' '.join(map('"{}"'.format, args)),
        'exit\n',
    ]

    # A separate process group lets the timeout interrupt the build without
    # interrupting this script, but it also ignores Ctrl+C, so only use it in CI.
    flags = (subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.BELOW_NORMAL_PRIORITY_CLASS
             if timeout is not None else 0)
    with subprocess.Popen(('cmd.exe', '/k'), cwd=cwd, encoding=ENCODING,
                          errors='replace', stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE if timeout is not None else None,
                          stderr=subprocess.STDOUT if timeout is not None else None,
                          creationflags=flags) as proc:
        output = _BuildOutput() if timeout is not None else None
        if output:
            reader = threading.Thread(target=output.drain, args=(proc.stdout,), daemon=True)
            reader.start()
        proc.stdin.write('\n'.join(cmd_input))
        proc.stdin.close()
        interrupted = False
        try:
            if output:
                deadline = time.monotonic() + timeout
                while proc.poll() is None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        _interrupt(proc)
                        interrupted = True
                        break
                    try:
                        proc.wait(min(120, remaining))
                    except subprocess.TimeoutExpired:
                        output.report()
            else:
                proc.wait()
        except BaseException:
            if proc.poll() is None:
                proc.kill()
            raise
        if output:
            reader.join()
        if interrupted:
            sys.exit(42)

    if proc.returncode != 0:
        raise subprocess.CalledProcessError(proc.returncode, args)


def make_tmp_paths():
    """Creates TMP and TEMP variable dirs so ninja won't fail"""
    for name in ('TMP', 'TEMP'):
        Path(os.environ[name]).mkdir(exist_ok=True)
