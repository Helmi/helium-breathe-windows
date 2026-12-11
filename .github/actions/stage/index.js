const core = require('@actions/core');
const io = require('@actions/io');
const exec = require('@actions/exec');
const {DefaultArtifactClient} = require('@actions/artifact');
const glob = require('@actions/glob');

const path = require('path');
const os = require('os');
const fs = require('fs/promises');

const buildRoot = process.env.HELIUM_BUILD_ROOT;
if (!buildRoot) throw new Error('HELIUM_BUILD_ROOT is not set');
const buildDirectory = path.join(buildRoot, 'build');
const archivePath = path.join(buildRoot, 'artifacts.zip');

async function run() {
    const started_at = Number(process.env.HELIUM_JOB_STARTED_AT) || Math.floor(Date.now() / 1000);

    process.on('SIGINT', function() {
    })
    const from_artifact = core.getBooleanInput('from_artifact', {required: true});
    const upload_final = core.getBooleanInput('upload_final', {required: false});

    const arm = core.getBooleanInput('arm', {required: false})
    console.log(`artifact: ${from_artifact}, upload_final: ${upload_final}`);

    const artifact = new DefaultArtifactClient();
    const artifactName = arm ? 'build-artifact-arm64' : 'build-artifact-x86_64';
    if (from_artifact && !upload_final) {
        const resumeRunId = core.getInput('resume_run_id');
        let findBy;
        if (resumeRunId) {
            if (!/^\d+$/.test(resumeRunId) || !Number.isSafeInteger(Number(resumeRunId))) {
                throw new Error('resume_run_id must be a numeric workflow run ID');
            }
            const [repositoryOwner, repositoryName] = process.env.GITHUB_REPOSITORY.split('/');
            findBy = {
                token: core.getInput('github_token', {required: true}),
                workflowRunId: Number(resumeRunId),
                repositoryOwner,
                repositoryName
            };
        }
        const artifactInfo = await artifact.getArtifact(artifactName, {findBy});
        console.log(`Restoring ${artifactName} (${artifactInfo.artifact.id}) from run ${resumeRunId || process.env.GITHUB_RUN_ID}`);
        await artifact.downloadArtifact(artifactInfo.artifact.id, {path: buildDirectory, findBy});
        await exec.exec('7z', ['x', path.join(buildDirectory, 'artifacts.zip'),
            `-o${buildDirectory}`, '-y']);
        await io.rmRF(path.join(buildDirectory, 'artifacts.zip'));
    }

    if (core.getBooleanInput('restore_only')) return;

    const args = ['build.py', '--ci', String(started_at),
        '--stage-minutes', core.getInput('stage_minutes') || '0']
    if (process.env.HELIUM_BUILD_JOBS) {
        args.push('-j', process.env.HELIUM_BUILD_JOBS);
    } else if (process.env.RUNNER_ENVIRONMENT === 'github-hosted') {
        const jobs = Math.max(1, Math.min(os.availableParallelism(),
            Math.floor(os.freemem() / (3 * 1024 ** 3))));
        args.push('-j', String(jobs));
    }

    if (arm)
        args.push('--arm')

    if (upload_final) {
        const finalDirectory = core.getInput('final_directory', {required: true});
        const globber = await glob.create(path.join(finalDirectory, 'helium*'),
            {matchDirectories: false});
        let packageList = await globber.glob();
        const finalArtifactName = arm ? 'helium-arm64' : 'helium-x86_64';
        const maxUploadAttempts = 5;
        for (let attempt = 1; attempt <= maxUploadAttempts; ++attempt) {
            try {
                await artifact.deleteArtifact(finalArtifactName);
            } catch (e) {
                // ignored
            }
            try {
                await artifact.uploadArtifact(finalArtifactName, packageList,
                    finalDirectory, { retentionDays: 7, compressionLevel: 0 });
                break;
            } catch (e) {
                console.error(`Upload artifact failed: ${e}`);
                if (attempt === maxUploadAttempts) throw e;
                // Wait 10 seconds between the attempts
                await new Promise(r => setTimeout(r, 10000));
            }
        }

        const { exitCode, stdout } = await exec.getExecOutput('python', [
            'helium-chromium\\utils\\helium_version.py',
            '--print',
            '--tree', 'helium-chromium',
            '--platform-tree', '.'
        ]);

        if (exitCode !== 0) throw `failed getting version: ${exitCode}`;
        core.setOutput('version', stdout.trim());
        core.setOutput('finished', true);
        return;
    }

    await exec.exec('python', ['-m', 'pip', 'install', 'requests', 'Pillow'], {
        cwd: buildRoot,
        ignoreReturnCode: true
    });
    const healthPath = path.join(buildRoot, 'runner-health.log');
    let healthSample;
    function sampleHealth() {
        if (healthSample) return healthSample;
        healthSample = (async () => {
            try {
                const {stdout} = await exec.getExecOutput('pwsh', ['-NoProfile', '-Command',
                    "$c = (Get-Counter '\\Memory\\Available MBytes', '\\Memory\\Committed Bytes', '\\Memory\\Commit Limit', '\\System\\Processor Queue Length' -ErrorAction Stop).CounterSamples; " +
                    '"{0:o} available_mb={1:F0} committed_bytes={2:F0} commit_limit_bytes={3:F0} cpu_queue={4:F0}" -f [DateTime]::UtcNow, $c[0].CookedValue, $c[1].CookedValue, $c[2].CookedValue, $c[3].CookedValue'
                ], {silent: true});
                const line = stdout.trim();
                await fs.appendFile(healthPath, line + '\n');
                console.log(`Runner health: ${line}`);
            } catch (e) {
                console.log(`Runner health sample unavailable: ${e.message}`);
            }
        })().finally(() => { healthSample = undefined; });
        return healthSample;
    }
    await sampleHealth();
    const healthTimer = setInterval(sampleHealth, 5 * 60 * 1000);
    let retCode;
    try {
        retCode = await exec.exec('python', args, {
            cwd: buildRoot,
            ignoreReturnCode: true
        });
    } finally {
        clearInterval(healthTimer);
        if (healthSample) await healthSample;
        if (retCode !== 0) {
            // Best effort: diagnostics must not prevent a resumable checkpoint.
            try {
                const globber = await glob.create([
                    healthPath,
                    path.join(buildDirectory, 'src/out/Default/siso_output*'),
                    path.join(buildDirectory, 'src/out/Default/siso_output/**'),
                    path.join(buildDirectory, 'src/out/Default/siso.INFO*')
                ].join('\n'), {matchDirectories: false});
                const logs = await globber.glob();
                if (logs.length) {
                    await artifact.uploadArtifact(`runner-diagnostics-${Date.now()}`,
                        logs, buildRoot, {retentionDays: 2, compressionLevel: 6});
                }
            } catch (e) {
                console.log(`Could not upload runner diagnostics: ${e.message}`);
            }
        }
    }

    if (retCode > 0 && retCode !== 42) {
        throw `Unexpected return code: ${retCode}`
    }

    core.setOutput('finished', retCode === 0);

    const package_here = retCode === 0 && core.getBooleanInput('package_here') &&
        Date.now() / 1000 - started_at < 5 * 60 * 60;
    core.setOutput('package_here', package_here);

    if (!package_here && core.getBooleanInput('save_artifact')) {
        // A graceful Siso shutdown must leave both checkpoint databases.
        for (const name of ['.siso_fs_state', '.siso_deps']) {
            const state = await fs.stat(path.join(buildDirectory, 'src', 'out', 'Default', name));
            if (!state.isFile() || state.size === 0) {
                throw new Error(`Missing Siso checkpoint: ${name}`);
            }
            console.log(`Siso checkpoint ${name}: ${state.size} bytes`);
        }
        await io.rmRF(path.join(buildDirectory, 'download_cache'));
        await io.rmRF(archivePath);
        await exec.exec('pwsh', ['-NoProfile', '-Command',
            'Get-PSDrive C,D -ErrorAction SilentlyContinue | Select-Object Name, Used, Free']);
        // 7z exits with 1 for non-fatal warnings (unreadable test dirs, dangling
        // links in the tree); only 2 and above mean the archive is unusable.
        const zipCode = await exec.exec('7z', ['a', '-tzip', archivePath,
            path.join(buildDirectory, 'src'), '-mx=3', '-mtc=on'],
            {ignoreReturnCode: true});
        if (zipCode > 1) {
            throw new Error(`7z failed with exit code ${zipCode}`);
        }
        const archive = await fs.stat(archivePath);
        if (!archive.isFile() || archive.size === 0) {
            throw new Error('Build archive is missing or empty');
        }
        console.log(`Build archive: ${archive.size} bytes`);
        for (let i = 0; i < 5; ++i) {
            try {
                await artifact.deleteArtifact(artifactName);
            } catch (e) {
                // ignored
            }
            try {
                await artifact.uploadArtifact(artifactName, [archivePath],
                    buildRoot, { retentionDays: 2, compressionLevel: 0 });
                break;
            } catch (e) {
                console.error(`Upload artifact failed: ${e}`);
                if (i === 4) throw e;
                // Wait 10 seconds between the attempts
                await new Promise(r => setTimeout(r, 10000));
            }
        }
    }
}

run().catch(err => core.setFailed(err.message || String(err)));
