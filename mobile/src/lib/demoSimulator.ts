import {
  EVENT_TYPE,
  SUBTYPE,
  activity,
  approvalRequest,
  assistantMessage,
  catchUpPage,
  elicitationComplete,
  elicitationRequest,
  heartbeat,
  history,
  logLine,
  modeChange,
  modelState,
  describeReasoningEffort,
  channelDown,
  channelUp,
  toolComplete,
  toolStart,
  userMessage,
  WORKSPACE_CAPABILITY,
  SESSION_FILES_CAPABILITY,
} from '@aasis21/weft-shared';
import type {
  ApprovalDecision,
  CurrentSessionModel,
  ElicitationResponse,
  EventEnvelope,
  ModeChange,
  ModelSet,
  PromptMessage,
  SessionApprovals,
  SessionModelOption,
} from '@aasis21/weft-shared';
import { attachDemoWorkspace } from './demoWorkspace';

export const DEMO_SESSION_ID = 'demo-session';
export const DEMO_CWD = '/home/user/my-project';

/** The demo session's side of its stream: what a real session sends and receives through Station. */
export interface DemoSessionChannel {
  send(message: EventEnvelope): Promise<void>;
  onEvent(eventType: string, handler: (message: EventEnvelope) => void): () => void;
}

/** What a real laptop would report from the session's model list, for the demo's model dropdown. */
const DEMO_MODELS: SessionModelOption[] = [
  { id: 'auto', name: 'Auto', efforts: [], defaultEffort: null },
  { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
];

/** Play the scripted demo session over `channel`. Returns a stop function. */
export function runDemoSession(channel: DemoSessionChannel): () => void {
  const timers: number[] = [];
  let demoModel: CurrentSessionModel = { modelId: 'claude-sonnet-5', name: 'Claude Sonnet 5', reasoningEffort: 'medium' };
  let demoApprovals: SessionApprovals = { mode: 'manual', available: ['manual', 'assisted', 'allow-all'] };
  const approvalLabel: Record<string, string> = { manual: 'Ask each time', assisted: 'AI review', 'allow-all': 'Allow all' };
  // Tracks which scripted tool is mid-run so a phone "interrupt" can end the right card.
  let runningToolId: string | null = null;
  const push = (delay: number, action: () => void | Promise<void>): void => {
    timers.push(window.setTimeout(() => void action(), delay));
  };

  const unsubs = [
    attachDemoWorkspace(channel),
    channel.onEvent(EVENT_TYPE.PROMPT, (message) => {
      const prompt = message as PromptMessage;
      void channel.send(logLine('info', `Prompt injected from phone: "${prompt.msg.text}"`));
      void channel.send(assistantMessage(`Queued your instruction: ${prompt.msg.text}`, 'demo-ack'));
    }),
    channel.onEvent(EVENT_TYPE.DECISION, (message) => {
      const decision = message as ApprovalDecision;
      void channel.send(logLine('info', `Permission ${decision.msg.requestId}: ${decision.msg.optionId}`));
      void channel.send(toolComplete('tool-1', 'powershell', decision.msg.optionId !== 'deny', 'native decision relayed'));
    }),
    channel.onEvent(EVENT_TYPE.ELICITATION_RESPONSE, (message) => {
      // The phone answered the ask_user form: dismiss it everywhere, then have the "agent"
      // react so the demo shows the round-trip (this is what respondToElicitation does live).
      const reply = message as ElicitationResponse;
      void channel.send(elicitationComplete(reply.msg.requestId, reply.msg.action));
      if (reply.msg.action === 'accept') {
        const target = String(reply.msg.content?.environment ?? 'staging');
        void channel.send(logLine('info', `ask_user answered: deploy → ${target}`));
        void channel.send(activity(true));
        void channel.send(
          assistantMessage(`Got it — deploying to **${target}**. Kicking off the pipeline now.`, 'demo-elicit-ack'),
        );
        window.setTimeout(() => void channel.send(activity(false)), 900);
      } else {
        void channel.send(logLine('warning', `ask_user ${reply.msg.action}ed — holding off on the deploy.`));
      }
    }),
    channel.onEvent(EVENT_TYPE.CONTROL, (message) => {
      if (message.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_REQUEST) {
        // The demo keeps no journal: there is never anything to catch up on.
        void channel.send(catchUpPage([], 'demo', 0, false));
        return;
      }
      if (message.eventSubtype === SUBTYPE.CONTROL.MODE) {
        const control = message as ModeChange;
        void channel.send(modeChange(control.msg.mode));
        void channel.send(logLine('info', `Session mode changed to ${control.msg.mode}`));
        return;
      }
      if (message.eventSubtype === SUBTYPE.CONTROL.MODEL_SET) {
        const change = (message as ModelSet).msg;
        if (change.approvalMode) {
          demoApprovals = { ...demoApprovals, mode: change.approvalMode };
          void channel.send(modelState({ current: demoModel, models: DEMO_MODELS, approvals: demoApprovals }));
          void channel.send(logLine('info', `▷ Approvals set to ${approvalLabel[change.approvalMode]} from your phone.`));
          return;
        }
        const target = DEMO_MODELS.find((model) => model.id === (change.modelId ?? demoModel.modelId));
        if (target) {
          const effort = change.reasoningEffort ?? (target.efforts.includes(demoModel.reasoningEffort ?? '') ? demoModel.reasoningEffort : target.defaultEffort);
          demoModel = { modelId: target.id, name: target.name, reasoningEffort: effort };
          void channel.send(modelState({ current: demoModel, models: DEMO_MODELS, approvals: demoApprovals }));
          void channel.send(logLine('info', `▷ Switched to ${[target.name, effort ? describeReasoningEffort(effort) : null].filter(Boolean).join(' · ')} from your phone.`));
        }
        return;
      }
      if (message.eventSubtype === SUBTYPE.CONTROL.INTERRUPT) {
        // Make the phone's Stop button visibly take effect: end the turn (busy=false)
        // and any running tool, then ack. busy=false hides Stop even mid text-stream.
        void channel.send(activity(false));
        if (runningToolId) {
          const name = runningToolId === 'tool-1' ? 'powershell' : 'view';
          void channel.send(toolComplete(runningToolId, name, false, '■ interrupted by user'));
          runningToolId = null;
        }
        void channel.send(logLine('warning', '■ Generation stopped by user (interrupt relayed).'));
      }
    }),
  ];

  const heartbeatTimer = window.setInterval(() => void channel.send(heartbeat()), 2_500);
  push(100, () => channel.send(channelUp(DEMO_CWD, 'Demo session', [WORKSPACE_CAPABILITY, SESSION_FILES_CAPABILITY])));
  push(150, () => channel.send(modelState({ current: demoModel, models: DEMO_MODELS, approvals: demoApprovals })));
  // Backfilled pre-join history (what happened before this phone "joined") — rendered
  // above the live stream under an "Earlier in this session" divider.
  push(250, () =>
    channel.send(
      history(
        [
          { turnIndex: 0, role: 'user', text: 'Earlier: what is Weft again?', ts: Date.now() - 600_000 },
          {
            turnIndex: 0,
            role: 'assistant',
            text: 'Weft connects your phone to Copilot CLI or local Copilot app sessions over an E2E-encrypted relay.',
            ts: Date.now() - 599_000,
          },
        ],
        null,
        false,
      ),
    ),
  );
  push(450, () => channel.send(logLine('info', 'Encrypted LocalTransport linked; relay sees envelopes only.')));
  // The turn begins: the agent starts generating text (no tool yet). This is exactly the
  // window the old Stop button missed — busy=true makes Stop appear during text streaming.
  push(600, () => channel.send(activity(true)));
  push(900, () =>
    channel.send(
      assistantMessage(
        "Hi — I'm your live `copilot` session, mirrored to your phone. Open the [Demo report](reports/summary.html) to try a file preview. Let me check the mobile build.",
        'demo-1',
      ),
    ),
  );
  push(1_700, () => {
    runningToolId = 'tool-1';
    void channel.send(toolStart('tool-1', 'powershell', { command: 'npm run build -w @aasis21/weft-mobile' }));
  });
  // A prompt typed at the LAPTOP terminal (origin 'terminal'), relayed so the phone's
  // transcript isn't missing the user side of terminal-driven turns. Shows a "Laptop" chip.
  push(2_400, () =>
    channel.send(userMessage('Did that build pass on the laptop?', 'terminal', 'demo-terminal-1')),
  );
  push(3_400, () => {
    if (runningToolId !== 'tool-1') return; // user already interrupted it
    runningToolId = null;
    void channel.send(toolComplete('tool-1', 'powershell', true, 'vite build ✓  104 modules transformed · dist/ ready in 1.21s'));
  });
  push(3_900, () =>
    channel.send(
      assistantMessage(
        "Build is green. Here's the gist of what changed:\n\n- Ported the **Anya** chat skin into Weft\n- Tool calls now render **inline**, collapsed by default\n- User prompts sit on the right, like a real chat\n\n```ts\nexport const shipped = true;\n```",
        'demo-2',
      ),
    ),
  );
  push(5_400, () => {
    runningToolId = 'tool-2';
    void channel.send(toolStart('tool-2', 'view', { path: 'mobile/src/App.tsx' }));
  });
  push(6_600, () => {
    if (runningToolId !== 'tool-2') return; // user already interrupted it
    runningToolId = null;
    void channel.send(toolComplete('tool-2', 'view', true, 'read 204 lines'));
    // The agent's loop goes idle here (next it just waits for the approval decision).
    void channel.send(activity(false));
  });
  push(7_200, () =>
    channel.send(
      approvalRequest('approval-1', 'powershell', { command: 'npm test' }, [
        { id: 'allow-once', label: 'Allow once' },
        { id: 'allow-always', label: 'Always allow this session' },
        { id: 'deny', label: 'Deny' },
      ]),
    ),
  );
  // The agent then asks a structured question (ask_user / elicitation) — answerable right on
  // the phone thanks to #64. Showcases select + toggle + free-text fields.
  push(8_600, () =>
    channel.send(
      elicitationRequest(
        'elicit-1',
        'Tests pass. Where should I deploy this build?',
        'form',
        {
          type: 'object',
          properties: {
            environment: {
              type: 'string',
              title: 'Deploy target',
              enum: ['staging', 'production'],
              enumNames: ['Staging', 'Production'],
              default: 'staging',
            },
            runMigrations: { type: 'boolean', title: 'Run DB migrations first?', default: true },
            note: { type: 'string', title: 'Release note', description: 'Shown in the deploy log (optional).' },
          },
          required: ['environment'],
        },
        'tool-elicit-1',
      ),
    ),
  );
  push(120_000, () => channel.send(channelDown('Demo script finished.')));

  return () => {
    window.clearInterval(heartbeatTimer);
    for (const timer of timers) window.clearTimeout(timer);
    for (const unsub of unsubs) unsub();
  };
}