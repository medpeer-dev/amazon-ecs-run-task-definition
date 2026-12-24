const core = require('@actions/core');
const { ECSClient, DescribeServicesCommand, RunTaskCommand, DescribeTasksCommand, waitUntilTasksStopped } = require('@aws-sdk/client-ecs');

// waitUntilTasksStopped の minDelay のデフォルト（秒）
const DEFAULT_MIN_DELAY = 6;

function parseCommand(command) {
  // for backwards compatibility
  if (command[0] === '[') {
    return JSON.parse(command);
  }

  const separator = command.includes("\n") ? "\n" : " ";
  return command.split(separator).map(s => s.trim());
}

// 省略時は空を返し、SDK のデフォルト（minDelay 6 秒、maxDelay 120 秒）を使う
function parseWaitDelay(input) {
  if (!input) {
    return {};
  }

  const maxDelay = Number(input);
  if (!/^[1-9][0-9]*$/.test(input) || !Number.isSafeInteger(maxDelay)) {
    throw new Error(`wait-max-delay-seconds must be a positive integer: ${input}`);
  }

  // SDK は minDelay が maxDelay より大きいとエラーにする
  return maxDelay < DEFAULT_MIN_DELAY ? { minDelay: maxDelay, maxDelay } : { maxDelay };
}

async function run() {
  try {
    const ecs = new ECSClient({
      customUserAgent: [['amazon-ecs-run-task-definition-for-github-actions', '1.0.0']]
    });

    // Get inputs
    const taskDefinition = core.getInput('task-definition', { required: true });
    const container = core.getInput('container', { required: true });
    const command = core.getInput('command', { required: true });
    const service = core.getInput('service', { required: true });
    const cluster = core.getInput('cluster', { required: true });
    const waitForStopped = core.getInput('wait-for-stopped', { required: false });
    const capacityProviderStrategy = core.getInput('capacity-provider-strategy', { required: false });
    const waitDelay = parseWaitDelay(core.getInput('wait-max-delay-seconds', { required: false }));

    // Fetch the configuration from a service
    core.debug('Fetch the configuration');
    let describeResponse;
    try {
      describeResponse = await ecs.send(new DescribeServicesCommand({
        services: [service],
        cluster: cluster
      }));
    } catch (error) {
      core.setFailed("Failed to fetch the configuration from a service: " + error.message);
      throw(error);
    }
    const serviceResponse = describeResponse.services[0];

    // capacityProviderStrategy and launchType cannot be specified together
    const placement = capacityProviderStrategy
      ? { capacityProviderStrategy: JSON.parse(capacityProviderStrategy) }
      : { capacityProviderStrategy: serviceResponse.capacityProviderStrategy, launchType: serviceResponse.launchType };

    // Starts a new task
    let taskResponse;
    try {
      const commandList = parseCommand(command);
      taskResponse = await ecs.send(new RunTaskCommand({
        ...placement,
        cluster: cluster,
        taskDefinition: taskDefinition,
        networkConfiguration: serviceResponse.networkConfiguration,
        overrides: {
          containerOverrides: [
            {
              name: container,
              command: commandList
            }
          ]
        }
      }));
    } catch (error) {
      core.setFailed("Failed to start a task in ECS: " + error.message);
      throw(error);
    }
    const taskArn = taskResponse.tasks[0].taskArn;
    core.setOutput('task-arn', taskArn);
    const taskId = taskArn.split('/').pop();
    const region = await ecs.config.region();
    core.info(`Task started. Watch this task's details in the Amazon ECS console: https://console.aws.amazon.com/ecs/home?${region}#/clusters/${cluster}/tasks/${taskId}/details`);

    // Wait for the task to stop
    if (waitForStopped && waitForStopped.toLowerCase() === 'true') {
      await waitUntilTasksStopped(
        { client: ecs, maxWaitTime: 600, ...waitDelay },
        { cluster: cluster, tasks: [taskArn] }
      );

      const describeTasksResponse = await ecs.send(new DescribeTasksCommand({
        cluster: cluster,
        tasks: [taskArn]
      }));
      const task = describeTasksResponse.tasks[0];
      const failedContainer = task.containers.find(c => c.exitCode != 0);
      if (failedContainer) {
        core.setFailed(`The exit code was ${failedContainer.exitCode} in the container.`);
      }
    } else {
      core.debug('Not waiting for the task to stop');
    }
  }
  catch (error) {
    core.setFailed(error.message);
    core.debug(error.stack);
  }
}

module.exports = { run, parseCommand };

/* istanbul ignore next */
if (require.main === module) {
    run();
}
