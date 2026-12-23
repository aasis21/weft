import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ModelStateMsg, PromptAttachment, SessionMode } from '@aasis21/weft-shared';
import { Composer } from '@/ui/composer/Composer';

const mockAttachment: PromptAttachment = {
  data: 'ZmFrZS1qcGVn',
  mimeType: 'image/jpeg',
  name: 'picked.jpg',
};

/** What the laptop reports: the current model with its effort, and the models it can switch to. */
const liveModels: ModelStateMsg = {
  current: { modelId: 'claude-opus-5.5', name: 'Claude Opus 5.5', reasoningEffort: 'high' },
  models: [
    { id: 'auto', name: 'Auto', efforts: [], defaultEffort: null },
    { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ],
};

const { fileToAttachment } = vi.hoisted(() => ({
  fileToAttachment: vi.fn<(file: File) => Promise<PromptAttachment>>(),
}));

const speechState = vi.hoisted(() => ({
  supported: false,
  listening: false,
  error: null as string | null,
  start: vi.fn<(onText: (text: string, isFinal: boolean) => void) => void>(),
  stop: vi.fn<() => void>(),
}));

vi.mock('@/lib/imageAttachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/imageAttachments')>();
  return {
    ...actual,
    fileToAttachment,
  };
});

const nativeState = vi.hoisted(() => ({
  native: false,
  getPhoto: vi.fn(),
  pickImages: vi.fn(),
}));

vi.mock('@/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform')>();
  return { ...actual, isNativePlatform: () => nativeState.native };
});

vi.mock('@capacitor/camera', () => ({
  Camera: { getPhoto: nativeState.getPhoto, pickImages: nativeState.pickImages },
  CameraResultType: { Uri: 'uri', Base64: 'base64', DataUrl: 'dataUrl' },
  CameraSource: { Prompt: 'PROMPT', Camera: 'CAMERA', Photos: 'PHOTOS' },
}));

vi.mock('@/ui/hooks/useSpeechInput', () => ({
  useSpeechInput: () => speechState,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderComposer(props: Partial<ComponentProps<typeof Composer>> = {}) {
  const defaults: ComponentProps<typeof Composer> = {
    sessionId: 'session-a',
    disabled: false,
    busy: false,
    mode: 'interactive' as SessionMode,
    onPrompt: vi.fn(),
    onInterrupt: vi.fn(),
    onModeChange: vi.fn(),
    onCommand: vi.fn(),
    onOpenVoiceMode: vi.fn(),
  };
  return {
    ...render(<Composer {...defaults} {...props} />),
    props: { ...defaults, ...props },
  };
}

describe('Composer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    fileToAttachment.mockResolvedValue(mockAttachment);
    nativeState.native = false;
    speechState.supported = false;
    speechState.listening = false;
    speechState.error = null;
  });

  it('renders the textbox above the action row controls', () => {
    const { container } = renderComposer();

    expect(screen.getByRole('textbox', { name: 'Message your Copilot session' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach image' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Session controls:/ })).toHaveClass('model-pill');
    expect(screen.queryByRole('button', { name: 'Interactive' })).not.toBeInTheDocument();
    expect(container.querySelector('.cwd-chip')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Vox' })).toBeEnabled();
    expect(container.querySelector('.composer-controls')).toBeInTheDocument();
  });

  it('opens one sheet for mode and model, drilling into a model to pick its effort', async () => {
    const user = userEvent.setup();
    const onModelChange = vi.fn();
    const onModeChange = vi.fn();
    renderComposer({ model: liveModels, onModelChange, onModeChange, mode: 'plan' as SessionMode });

    await user.click(screen.getByRole('button', { name: 'Session controls: Plan · Opus 5.5 · High' }));
    const sheet = screen.getByRole('dialog', { name: 'Session controls' });
    const group = (name: string) => within(sheet).getByRole('radiogroup', { name: new RegExp(`^${name}\\b`) });
    expect(within(group('Mode')).getByRole('radio', { name: 'Plan' })).toHaveAttribute('aria-checked', 'true');
    expect(within(sheet).queryByRole('radiogroup', { name: /Effort/ })).not.toBeInTheDocument();
    const opus = within(group('Model')).getByRole('radio', { name: /^Claude Opus 5\.5/ });
    expect(opus).toHaveAttribute('aria-checked', 'true');
    expect(opus).toHaveTextContent('High');
    expect(opus).toHaveTextContent('›');
    expect(within(group('Model')).getByRole('radio', { name: /^Auto/ })).not.toHaveTextContent('›');

    await user.click(within(group('Mode')).getByRole('radio', { name: 'Autopilot' }));
    expect(onModeChange).toHaveBeenCalledWith('autopilot');

    await user.click(within(group('Model')).getByRole('radio', { name: /GPT-6\.1 Sol/ }));
    expect(onModelChange).not.toHaveBeenCalled();
    const efforts = within(sheet).getByRole('radiogroup', { name: 'Effort for GPT-6.1 Sol' });
    const levels = within(efforts).getAllByRole('radio');
    expect(levels).toHaveLength(3);
    expect(levels[0]).toHaveFocus();
    // The current effort (High) is kept as the pre-selection because GPT-6.1 Sol supports it.
    expect(within(efforts).getByRole('radio', { name: /^High/ })).toHaveAttribute('aria-checked', 'true');
    expect(within(efforts).getByRole('radio', { name: /^Medium, model default/ })).toHaveTextContent('· default');

    await user.click(within(efforts).getByRole('radio', { name: /^Low/ }));
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenLastCalledWith({ modelId: 'gpt-6.1-sol', reasoningEffort: 'low' });
    expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();

    // Reopening starts back on the main page.
    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    expect(within(screen.getByRole('dialog', { name: 'Session controls' })).getByRole('radiogroup', { name: 'Mode' }))
      .toBeInTheDocument();
  });

  it('pre-selects the model default when the current effort is unsupported, and Back changes nothing', async () => {
    const user = userEvent.setup();
    const onModelChange = vi.fn();
    renderComposer({
      model: { ...liveModels, current: { ...liveModels.current!, reasoningEffort: 'xhigh' } },
      onModelChange,
    });

    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    const sheet = screen.getByRole('dialog', { name: 'Session controls' });
    await user.click(within(sheet).getByRole('radio', { name: /GPT-6\.1 Sol/ }));
    const efforts = within(sheet).getByRole('radiogroup', { name: 'Effort for GPT-6.1 Sol' });
    expect(within(efforts).getAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true')
      .map((r) => r.getAttribute('aria-label'))).toEqual([expect.stringMatching(/^Medium, model default/)]);

    await user.click(within(sheet).getByRole('button', { name: 'Back' }));
    expect(onModelChange).not.toHaveBeenCalled();
    expect(within(sheet).queryByRole('radiogroup', { name: /^Effort for/ })).not.toBeInTheDocument();
    expect(within(sheet).getByRole('radio', { name: /GPT-6\.1 Sol/ })).toHaveFocus();
  });

  it('changes only the effort when picking a level for the current model', async () => {
    const user = userEvent.setup();
    const onModelChange = vi.fn();
    renderComposer({ model: liveModels, onModelChange });

    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    const sheet = screen.getByRole('dialog', { name: 'Session controls' });
    await user.click(within(sheet).getByRole('radio', { name: /^Claude Opus 5\.5/ }));
    const efforts = within(sheet).getByRole('radiogroup', { name: 'Effort for Claude Opus 5.5' });
    expect(within(efforts).getAllByRole('radio')).toHaveLength(4);
    expect(within(efforts).getByRole('radio', { name: /^High/ })).toHaveAttribute('aria-checked', 'true');

    await user.click(within(efforts).getByRole('radio', { name: /^Low/ }));
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenLastCalledWith({ reasoningEffort: 'low' });
    expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
  });

  it('switches immediately to a model without effort levels and closes the sheet', async () => {
    const user = userEvent.setup();
    const onModelChange = vi.fn();
    renderComposer({ model: liveModels, onModelChange });

    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    const sheet = screen.getByRole('dialog', { name: 'Session controls' });
    await user.click(within(within(sheet).getByRole('radiogroup', { name: 'Model' })).getByRole('radio', { name: /^Auto/ }));
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenLastCalledWith({ modelId: 'auto' });
    expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
  });

  it('tells you changes apply from the next message while Copilot is working', async () => {
    const user = userEvent.setup();
    renderComposer({ model: liveModels, onModelChange: vi.fn(), busy: true });
    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    expect(screen.getByText('Applies from your next message.')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: /GPT-6\.1 Sol/ }));
    expect(screen.getByText('Applies from your next message.')).toBeInTheDocument();
  });

  it('shows no mode description and hides Approvals when the laptop does not report them', async () => {
    const user = userEvent.setup();
    renderComposer({ model: liveModels, onModelChange: vi.fn(), mode: 'autopilot' as SessionMode });
    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    const sheet = screen.getByRole('dialog', { name: 'Session controls' });
    expect(within(sheet).getByRole('radio', { name: 'Autopilot' })).toHaveAttribute('aria-checked', 'true');
    expect(within(sheet).queryByText(/Asks before|plan with you|Keeps working/)).not.toBeInTheDocument();
    expect(within(sheet).queryByRole('radiogroup', { name: 'Approvals' })).not.toBeInTheDocument();
  });

  it('offers only the available approval modes and switches without closing the sheet', async () => {
    const user = userEvent.setup();
    const onModelChange = vi.fn();
    renderComposer({ model: { ...liveModels, approvals: { mode: 'manual', available: ['manual', 'assisted'] } }, onModelChange });
    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    const approvals = within(screen.getByRole('dialog', { name: 'Session controls' })).getByRole('radiogroup', { name: 'Approvals' });
    expect(within(approvals).getAllByRole('radio').map((radio) => radio.textContent)).toEqual(['Ask each time', 'AI review']);
    expect(within(approvals).getByRole('radio', { name: 'Ask each time' })).toHaveAttribute('aria-checked', 'true');

    await user.click(within(approvals).getByRole('radio', { name: 'Ask each time' }));
    expect(onModelChange).not.toHaveBeenCalled();
    await user.click(within(approvals).getByRole('radio', { name: 'AI review' }));
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenLastCalledWith({ approvalMode: 'assisted' });
    expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
  });

  it('asks for confirmation before allowing every tool', async () => {
    const user = userEvent.setup();
    const onModelChange = vi.fn();
    renderComposer({
      model: { ...liveModels, approvals: { mode: 'assisted', available: ['manual', 'assisted', 'allow-all'] } },
      onModelChange,
    });
    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    const sheet = screen.getByRole('dialog', { name: 'Session controls' });
    const allowAll = within(within(sheet).getByRole('radiogroup', { name: 'Approvals' })).getByRole('radio', { name: 'Allow all' });

    await user.click(allowAll);
    const confirm = within(sheet).getByRole('alertdialog');
    expect(confirm).toHaveTextContent('Approve every tool, path and URL without asking?');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(within(sheet).queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onModelChange).not.toHaveBeenCalled();

    await user.click(allowAll);
    await user.click(within(within(sheet).getByRole('alertdialog')).getByRole('button', { name: 'Allow all' }));
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenLastCalledWith({ approvalMode: 'allow-all' });
    expect(within(sheet).queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
  });

  it('marks Medium as the default effort when the laptop reports levels but no default', async () => {
    const user = userEvent.setup();
    renderComposer({
      model: {
        current: { modelId: 'auto', name: 'Auto', reasoningEffort: null },
        models: [
          { id: 'auto', name: 'Auto', efforts: [], defaultEffort: null },
          { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high'], defaultEffort: null },
        ],
      },
      onModelChange: vi.fn(),
    });

    await user.click(screen.getByRole('button', { name: /^Session controls:/ }));
    await user.click(screen.getByRole('radio', { name: /GPT-6\.1 Sol/ }));
    const efforts = screen.getByRole('radiogroup', { name: 'Effort for GPT-6.1 Sol' });
    const medium = within(efforts).getByRole('radio', { name: /^Medium, model default/ });
    expect(medium).toHaveTextContent('· default');
    expect(medium).toHaveAttribute('aria-checked', 'true');
    expect(within(efforts).getAllByRole('radio').filter((r) => /model default/.test(r.getAttribute('aria-label') ?? '')))
      .toHaveLength(1);
  });

  it('keeps the last known model · effort on the greyed pill while disabled', () => {
    const { rerender, props } = renderComposer({ model: liveModels, onModelChange: vi.fn(), mode: 'plan' as SessionMode });
    expect(screen.getByRole('button', { name: 'Session controls: Plan · Opus 5.5 · High' })).toBeEnabled();

    rerender(<Composer {...props} disabled />);
    const pill = screen.getByRole('button', { name: 'Session controls: Opus 5.5 · High' });
    expect(pill).toBeDisabled();
    expect(pill).toHaveTextContent('Opus 5.5 · High');
    expect(pill).not.toHaveTextContent('Model');
  });

  describe('sheet gestures', () => {
    /** jsdom has no layout or real timing, so drags are driven by clientY and a controlled clock. */
    let clock: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    });
    afterEach(() => {
      clock.mockRestore();
    });

    const openSheet = () => {
      renderComposer({ model: liveModels, onModelChange: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: /^Session controls:/ }));
      const sheet = screen.getByRole('dialog', { name: 'Session controls' });
      return { sheet, grip: sheet.querySelector('.controls-grip') as HTMLElement };
    };

    it('follows the finger and closes when the grip is dragged down past the threshold', () => {
      const { sheet, grip } = openSheet();
      fireEvent.pointerDown(grip, { pointerId: 1, clientY: 100 });
      clock.mockReturnValue(1200);
      fireEvent.pointerMove(grip, { pointerId: 1, clientY: 150 });
      expect(sheet.style.transform).toBe('translate(-50%, 50px)');
      clock.mockReturnValue(1400);
      fireEvent.pointerMove(grip, { pointerId: 1, clientY: 190 });
      clock.mockReturnValue(1600);
      fireEvent.pointerUp(grip, { pointerId: 1, clientY: 190 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });

    it('snaps back after a short, slow drag', () => {
      const { sheet, grip } = openSheet();
      fireEvent.pointerDown(grip, { pointerId: 1, clientY: 100 });
      clock.mockReturnValue(1200);
      fireEvent.pointerMove(grip, { pointerId: 1, clientY: 140 });
      clock.mockReturnValue(1400);
      fireEvent.pointerUp(grip, { pointerId: 1, clientY: 140 });
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBe(sheet);
      expect(sheet.style.transform).toBe('');
      expect(sheet).toHaveClass('is-snapping');
    });

    it('closes on a fast downward flick even when it is short', () => {
      const { grip } = openSheet();
      fireEvent.pointerDown(grip, { pointerId: 1, clientY: 100 });
      clock.mockReturnValue(1040);
      fireEvent.pointerMove(grip, { pointerId: 1, clientY: 140 });
      fireEvent.pointerUp(grip, { pointerId: 1, clientY: 140 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });

    it('does not drag from inside a scrolled model list, which scrolls first', () => {
      const { sheet } = openSheet();
      const list = sheet.querySelector('.controls-scroll') as HTMLElement;
      Object.defineProperty(list, 'scrollTop', { configurable: true, value: 60 });
      const row = within(sheet).getByRole('radio', { name: /GPT-6\.1 Sol/ });
      fireEvent.pointerDown(row, { pointerId: 1, clientY: 100 });
      clock.mockReturnValue(1200);
      fireEvent.pointerMove(row, { pointerId: 1, clientY: 300 });
      fireEvent.pointerUp(row, { pointerId: 1, clientY: 300 });
      expect(sheet.style.transform).toBe('');
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
    });

    it('drags down from the top of the model list and closes', () => {
      const { sheet } = openSheet();
      const row = within(sheet).getByRole('radio', { name: /GPT-6\.1 Sol/ });
      fireEvent.pointerDown(row, { pointerId: 1, clientY: 100 });
      clock.mockReturnValue(1200);
      fireEvent.pointerMove(row, { pointerId: 1, clientY: 160 });
      expect(sheet.style.transform).toBe('translate(-50%, 60px)');
      clock.mockReturnValue(1400);
      fireEvent.pointerMove(row, { pointerId: 1, clientY: 200 });
      fireEvent.pointerUp(row, { pointerId: 1, clientY: 200 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });

    it('lets an upward drag at the top of the list scroll it instead of moving the sheet', () => {
      const { sheet } = openSheet();
      const row = within(sheet).getByRole('radio', { name: /GPT-6\.1 Sol/ });
      fireEvent.pointerDown(row, { pointerId: 1, clientY: 300 });
      clock.mockReturnValue(1100);
      fireEvent.pointerMove(row, { pointerId: 1, clientY: 280 });
      fireEvent.pointerMove(row, { pointerId: 1, clientY: 400 });
      fireEvent.pointerUp(row, { pointerId: 1, clientY: 400 });
      expect(sheet.style.transform).toBe('');
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
    });

    it('drags down from the header title and the mode buttons', () => {
      const { sheet } = openSheet();
      const title = within(sheet).getByText('Session controls');
      fireEvent.pointerDown(title, { pointerId: 1, clientY: 100 });
      clock.mockReturnValue(1300);
      fireEvent.pointerMove(title, { pointerId: 1, clientY: 200 });
      fireEvent.pointerUp(title, { pointerId: 1, clientY: 200 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /^Session controls:/ }));
      const reopened = screen.getByRole('dialog', { name: 'Session controls' });
      const plan = within(reopened).getByRole('radio', { name: 'Plan' });
      fireEvent.pointerDown(plan, { pointerId: 2, clientY: 100 });
      clock.mockReturnValue(1600);
      fireEvent.pointerMove(plan, { pointerId: 2, clientY: 200 });
      fireEvent.pointerUp(plan, { pointerId: 2, clientY: 200 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });

    const swipe = (el: Element, from: { x: number; y: number }, to: { x: number; y: number }) => {
      fireEvent.pointerDown(el, { pointerId: 7, clientX: from.x, clientY: from.y });
      fireEvent.pointerMove(el, { pointerId: 7, clientX: (from.x + to.x) / 2, clientY: (from.y + to.y) / 2 });
      fireEvent.pointerMove(el, { pointerId: 7, clientX: to.x, clientY: to.y });
      fireEvent.pointerUp(el, { pointerId: 7, clientX: to.x, clientY: to.y });
    };

    it('opens on a swipe up that starts in the textarea', () => {
      renderComposer({ model: liveModels, onModelChange: vi.fn() });
      swipe(screen.getByRole('textbox', { name: 'Message your Copilot session' }), { x: 100, y: 500 }, { x: 104, y: 440 });
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
    });

    it('opens on a swipe up from the buttons row and swallows the click that ends it', () => {
      const onPrompt = vi.fn();
      const { container } = renderComposer({ model: liveModels, onModelChange: vi.fn(), onPrompt });
      fireEvent.change(screen.getByRole('textbox', { name: 'Message your Copilot session' }), { target: { value: 'hi' } });
      const sendButton = screen.getByRole('button', { name: /^Send/ });
      swipe(sendButton, { x: 300, y: 600 }, { x: 290, y: 540 });
      fireEvent.click(sendButton);
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
      expect(onPrompt).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      swipe(container.querySelector('.composer-controls') as Element, { x: 20, y: 600 }, { x: 20, y: 555 });
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
    });

    it('leaves taps, short or sideways moves, and downward swipes alone', () => {
      const onPrompt = vi.fn();
      renderComposer({ model: liveModels, onModelChange: vi.fn(), onPrompt });
      const textarea = screen.getByRole('textbox', { name: 'Message your Copilot session' });
      swipe(textarea, { x: 100, y: 500 }, { x: 100, y: 500 });
      swipe(textarea, { x: 100, y: 500 }, { x: 100, y: 470 });
      swipe(textarea, { x: 100, y: 500 }, { x: 200, y: 450 });
      swipe(textarea, { x: 100, y: 500 }, { x: 100, y: 600 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();

      fireEvent.change(textarea, { target: { value: 'hi' } });
      const sendButton = screen.getByRole('button', { name: /^Send/ });
      fireEvent.pointerDown(sendButton, { pointerId: 8, clientX: 300, clientY: 600 });
      fireEvent.pointerUp(sendButton, { pointerId: 8, clientX: 300, clientY: 600 });
      fireEvent.click(sendButton);
      expect(onPrompt).toHaveBeenCalledTimes(1);
    });

    it('lets a scrolled textarea scroll instead of opening the sheet', () => {
      renderComposer({ model: liveModels, onModelChange: vi.fn() });
      const textarea = screen.getByRole('textbox', { name: 'Message your Copilot session' });
      Object.defineProperty(textarea, 'scrollTop', { configurable: true, value: 24 });
      swipe(textarea, { x: 100, y: 500 }, { x: 100, y: 400 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });

    it('does not open from a long-press drag (text selection) or while disabled', () => {
      const { rerender, props } = renderComposer({ model: liveModels, onModelChange: vi.fn() });
      const textarea = screen.getByRole('textbox', { name: 'Message your Copilot session' });
      fireEvent.pointerDown(textarea, { pointerId: 9, clientX: 100, clientY: 500 });
      clock.mockReturnValue(1700);
      fireEvent.pointerMove(textarea, { pointerId: 9, clientX: 100, clientY: 440 });
      fireEvent.pointerUp(textarea, { pointerId: 9, clientX: 100, clientY: 440 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();

      rerender(<Composer {...props} disabled />);
      swipe(screen.getByRole('textbox', { name: 'Message your Copilot session' }), { x: 100, y: 500 }, { x: 100, y: 400 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });

    it('opens on a swipe up from the pill, while a tap still toggles it', () => {
      renderComposer({ model: liveModels, onModelChange: vi.fn() });
      const pill = screen.getByRole('button', { name: /^Session controls:/ });
      fireEvent.pointerDown(pill, { pointerId: 1, clientX: 50, clientY: 500 });
      fireEvent.pointerMove(pill, { pointerId: 1, clientX: 52, clientY: 480 });
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
      fireEvent.pointerMove(pill, { pointerId: 1, clientX: 55, clientY: 450 });
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();
      // The click the browser fires at the end of the swipe must not toggle it shut again.
      fireEvent.pointerUp(pill, { pointerId: 1, clientX: 55, clientY: 450 });
      fireEvent.click(pill);
      expect(screen.getByRole('dialog', { name: 'Session controls' })).toBeInTheDocument();

      clock.mockReturnValue(3000);
      fireEvent.click(pill);
      expect(screen.queryByRole('dialog', { name: 'Session controls' })).not.toBeInTheDocument();
    });
  });

  it('explains a closed session in the disabled placeholder', () => {
    const { rerender, props } = renderComposer({ disabled: true });
    expect(screen.getByRole('textbox', { name: 'Message your Copilot session' })).toHaveAttribute(
      'placeholder',
      'Session closed on the laptop — Resume to continue.',
    );

    rerender(<Composer {...props} disabled={false} />);
    expect(screen.getByRole('textbox', { name: 'Message your Copilot session' })).toHaveAttribute(
      'placeholder',
      'Message your Copilot session…',
    );
  });

  it('sends typed text from the button and Ctrl+Enter, but not empty text or plain Enter', async () => {
    const user = userEvent.setup();
    const onPrompt = vi.fn();
    renderComposer({ onPrompt });
    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

    await user.type(textbox, 'hello weft');
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onPrompt).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onPrompt).toHaveBeenCalledWith('hello weft', undefined);
    expect(textbox).toHaveValue('');

    await user.type(textbox, 'hardware shortcut');
    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
    expect(onPrompt).toHaveBeenLastCalledWith('hardware shortcut', undefined);

    await user.clear(textbox);
    expect(screen.getByRole('button', { name: 'Open Vox' })).toBeEnabled();
  });

  it('on desktop (mouse + hover input), plain Enter sends and Shift/Ctrl+Enter inserts a newline', async () => {
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(hover: hover) and (pointer: fine)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const user = userEvent.setup();
      const onPrompt = vi.fn();
      renderComposer({ onPrompt });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, 'newline please');
      fireEvent.keyDown(textbox, { key: 'Enter', shiftKey: true });
      expect(onPrompt).not.toHaveBeenCalled();
      fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
      expect(onPrompt).not.toHaveBeenCalled();

      fireEvent.keyDown(textbox, { key: 'Enter' });
      expect(onPrompt).toHaveBeenCalledWith('newline please', undefined);
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it('morphs the primary empty action into voice mode and back to send', async () => {
    const user = userEvent.setup();
    const onOpenVoiceMode = vi.fn();
    renderComposer({ onOpenVoiceMode });
    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

    await user.click(screen.getByRole('button', { name: 'Open Vox' }));
    expect(onOpenVoiceMode).toHaveBeenCalledTimes(1);

    await user.type(textbox, 'hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('uses distinct labels and icons for dictation and full voice mode', () => {
    speechState.supported = true;
    renderComposer();

    const dictation = screen.getByRole('button', { name: 'Start dictation' });
    const voiceMode = screen.getByRole('button', { name: 'Open Vox' });
    expect(dictation.querySelector('path')).toBeInTheDocument();
    expect(voiceMode.querySelectorAll('rect')).toHaveLength(4);
    expect(dictation.querySelector('svg')?.innerHTML).not.toBe(voiceMode.querySelector('svg')?.innerHTML);
  });

  it('shows Stop, Queue, and Steer while busy', async () => {
    const user = userEvent.setup();
    const onPrompt = vi.fn();
    const onInterrupt = vi.fn();
    renderComposer({ busy: true, onPrompt, onInterrupt });

    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });
    expect(textbox).toHaveAttribute('placeholder', 'Steer the current turn…');
    expect(screen.queryByRole('button', { name: 'Steer current turn' })).not.toBeInTheDocument();

    await user.type(textbox, 'run the integration tests next');
    await user.click(screen.getByRole('button', { name: 'Queue after current turn' }));

    expect(onPrompt).toHaveBeenCalledWith('run the integration tests next', undefined, 'enqueue');
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('');

    await user.type(textbox, 'focus on the failing test');
    await user.click(screen.getByRole('button', { name: 'Steer current turn' }));

    expect(onPrompt).toHaveBeenCalledWith('focus on the failing test', undefined);
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('');

    await user.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it('converts a picked image into an attachment preview and sends it', async () => {
    const user = userEvent.setup();
    const onPrompt = vi.fn();
    const { container } = renderComposer({ onPrompt });
    const input = container.querySelector<HTMLInputElement>('input[type="file"].composer-file-input');
    expect(input).toBeInTheDocument();

    const file = new File(['fake'], 'picked.png', { type: 'image/png' });
    fireEvent.change(input!, { target: { files: [file] } });

    expect(fileToAttachment).toHaveBeenCalledWith(file);
    expect(await screen.findByRole('img', { name: 'picked.jpg' })).toHaveAttribute(
      'src',
      'data:image/jpeg;base64,ZmFrZS1qcGVn',
    );

    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onPrompt).toHaveBeenCalledWith('', [mockAttachment]));
    expect(localStorage.getItem('weft.draft-attachments.v1.session-a')).toBeNull();
  });

  it('attaches an image pasted into the textbox (desktop Ctrl+V) without affecting text paste', async () => {
    const onPrompt = vi.fn();
    renderComposer({ onPrompt });
    const textbox = screen.getByLabelText('Message your Copilot session');

    const file = new File(['fake'], 'pasted.png', { type: 'image/png' });
    const imageItem = { kind: 'file', type: 'image/png', getAsFile: () => file } as DataTransferItem;
    fireEvent.paste(textbox, { clipboardData: { items: [imageItem] } });

    expect(fileToAttachment).toHaveBeenCalledWith(file);
    expect(await screen.findByRole('img', { name: 'picked.jpg' })).toBeInTheDocument();

    // Plain text paste (no file items) should not call fileToAttachment again and should not be intercepted.
    fileToAttachment.mockClear();
    const textItem = { kind: 'string', type: 'text/plain', getAsFile: () => null } as DataTransferItem;
    fireEvent.paste(textbox, { clipboardData: { items: [textItem] } });
    expect(fileToAttachment).not.toHaveBeenCalled();
  });

  it('attaches an image file dropped onto the composer shell', async () => {
    const { container } = renderComposer();
    const shell = container.querySelector('.composer-shell');
    expect(shell).not.toBeNull();

    const file = new File(['fake'], 'dropped.png', { type: 'image/png' });
    fireEvent.dragEnter(shell as Element, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(container.querySelector('.composer-shell-dragover')).not.toBeNull();

    fireEvent.drop(shell as Element, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(fileToAttachment).toHaveBeenCalledWith(file);
    expect(await screen.findByRole('img', { name: 'picked.jpg' })).toBeInTheDocument();
    expect(container.querySelector('.composer-shell-dragover')).toBeNull();
  });

  it('keeps the attachment spinner visible until concurrent picks finish', async () => {
    const first = deferred<PromptAttachment>();
    const second = deferred<PromptAttachment>();
    fileToAttachment.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    localStorage.setItem('weft.draft-attachments.v1.session-a', JSON.stringify([mockAttachment]));
    const { container } = renderComposer();
    const input = container.querySelector<HTMLInputElement>('input[type="file"].composer-file-input');

    fireEvent.change(input!, { target: { files: [new File(['one'], 'one.png', { type: 'image/png' })] } });
    await waitFor(() => expect(container.querySelector('.attachment-loading')).toBeInTheDocument());
    fireEvent.change(input!, { target: { files: [new File(['two'], 'two.png', { type: 'image/png' })] } });

    await act(async () => {
      first.resolve({ ...mockAttachment, name: 'one.jpg' });
      await first.promise;
    });
    await waitFor(() => expect(screen.getByRole('img', { name: 'one.jpg' })).toBeInTheDocument());
    expect(container.querySelector('.attachment-loading')).toBeInTheDocument();

    await act(async () => {
      second.resolve({ ...mockAttachment, name: 'two.jpg' });
      await second.promise;
    });
    await waitFor(() => expect(container.querySelector('.attachment-loading')).not.toBeInTheDocument());
    expect(screen.getByRole('img', { name: 'two.jpg' })).toBeInTheDocument();
  });

  it('retargets the one hidden input for camera capture, then back for the library', async () => {
    const user = userEvent.setup();
    const { container } = renderComposer();

    await user.click(screen.getByRole('button', { name: 'Attach image' }));
    expect(screen.getByRole('menuitem', { name: /Take Photo/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Choose from Library/ })).toBeInTheDocument();

    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"].composer-file-input'));
    expect(inputs).toHaveLength(1);
    const input = inputs[0]!;

    await user.click(screen.getByRole('menuitem', { name: /Take Photo/ }));
    expect(input.getAttribute('capture')).toBe('environment');
    expect(input.getAttribute('accept')).toBe('image/*');
    expect(input.multiple).toBe(false);

    fireEvent.change(input, { target: { files: [new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })] } });
    expect(fileToAttachment).toHaveBeenCalledWith(expect.objectContaining({ name: 'photo.jpg' }));
    expect(await screen.findByRole('img', { name: 'picked.jpg' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Attach image' }));
    await user.click(screen.getByRole('menuitem', { name: /Choose from Library/ }));
    expect(input.hasAttribute('capture')).toBe(false);
    expect(input.multiple).toBe(true);
  });

  it('lets the keyboard suggest, autocorrect and capitalise in the message box', () => {
    renderComposer();
    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

    expect(textbox.getAttribute('spellcheck')).not.toBe('false');
    expect(textbox).toHaveAttribute('autocorrect', 'on');
    expect(textbox).toHaveAttribute('autocapitalize', 'sentences');
  });

  describe('native picker (Android app)', () => {
    const fetchMock = vi.fn(async () => new Response(new Blob(['jpeg'], { type: 'image/jpeg' })));

    beforeEach(() => {
      nativeState.native = true;
      fetchMock.mockClear();
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function choose(item: RegExp): Promise<void> {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Attach image' }));
      await user.click(screen.getByRole('menuitem', { name: item }));
    }

    it('picks several library images through the system picker, limited to the free slots', async () => {
      localStorage.setItem('weft.draft-attachments.v1.session-a', JSON.stringify([mockAttachment, mockAttachment]));
      nativeState.pickImages.mockResolvedValue({
        photos: [
          { webPath: 'https://localhost/_capacitor_file_/cache/one.jpg', path: 'file:///cache/one.jpg', format: 'jpeg' },
          { webPath: 'https://localhost/_capacitor_file_/cache/two%20b.jpg', format: 'jpeg' },
        ],
      });
      const { container } = renderComposer();
      const input = container.querySelector<HTMLInputElement>('input[type="file"].composer-file-input')!;
      const click = vi.spyOn(input, 'click');

      await choose(/Choose from Library/);

      expect(nativeState.pickImages).toHaveBeenCalledWith({ quality: 70, width: 1024, limit: 4 });
      await waitFor(() => expect(fileToAttachment).toHaveBeenCalledTimes(2));
      expect(fileToAttachment).toHaveBeenCalledWith(expect.objectContaining({ name: 'one.jpg', type: 'image/jpeg' }));
      expect(fileToAttachment).toHaveBeenCalledWith(expect.objectContaining({ name: 'two b.jpg' }));
      await waitFor(() => expect(screen.getAllByRole('img', { name: 'picked.jpg' })).toHaveLength(4));
      expect(click).not.toHaveBeenCalled();
    });

    it('takes a photo with the native camera app', async () => {
      nativeState.getPhoto.mockResolvedValue({
        webPath: 'https://localhost/_capacitor_file_/cache/JPEG_1.jpg',
        format: 'jpeg',
        saved: false,
      });
      renderComposer();

      await choose(/Take Photo/);

      expect(nativeState.getPhoto).toHaveBeenCalledWith({
        quality: 70,
        width: 1024,
        source: 'CAMERA',
        resultType: 'uri',
        correctOrientation: true,
      });
      expect(await screen.findByRole('img', { name: 'picked.jpg' })).toBeInTheDocument();
      expect(fileToAttachment).toHaveBeenCalledWith(expect.objectContaining({ name: 'JPEG_1.jpg' }));
    });

    it('stays silent when the user cancels, and explains a denied camera permission', async () => {
      nativeState.pickImages.mockRejectedValue(new Error('User cancelled photos app'));
      renderComposer();

      await choose(/Choose from Library/);
      await waitFor(() => expect(nativeState.pickImages).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      nativeState.getPhoto.mockRejectedValue(new Error('User denied access to camera'));
      await choose(/Take Photo/);
      expect(await screen.findByRole('status')).toHaveTextContent('Allow camera access for Weft in Android settings.');

      nativeState.getPhoto.mockRejectedValue(new Error('Unable to process image'));
      await choose(/Take Photo/);
      expect(await screen.findByText("Couldn't attach image.")).toBeInTheDocument();
      expect(fileToAttachment).not.toHaveBeenCalled();
    });
  });

  it('does not attach an image picked in a previous session after switching sessions', async () => {
    const pending = deferred<PromptAttachment>();
    fileToAttachment.mockReturnValueOnce(pending.promise);
    const rendered = renderComposer();
    const input = rendered.container.querySelector<HTMLInputElement>('input[type="file"].composer-file-input');
    const file = new File(['fake'], 'picked.png', { type: 'image/png' });

    fireEvent.change(input!, { target: { files: [file] } });
    rendered.rerender(<Composer {...rendered.props} sessionId="session-b" />);
    pending.resolve(mockAttachment);
    await pending.promise;
    await Promise.resolve();

    expect(screen.queryByRole('img', { name: 'picked.jpg' })).not.toBeInTheDocument();
    expect(localStorage.getItem('weft.draft-attachments.v1.session-a')).toBeNull();
    expect(localStorage.getItem('weft.draft-attachments.v1.session-b')).toBeNull();
  });

  it('restores attached images per session', async () => {
    const rendered = renderComposer();
    const input = rendered.container.querySelector<HTMLInputElement>('input[type="file"].composer-file-input');
    const file = new File(['fake'], 'picked.png', { type: 'image/png' });

    fireEvent.change(input!, { target: { files: [file] } });
    expect(await screen.findByRole('img', { name: 'picked.jpg' })).toBeInTheDocument();
    expect(localStorage.getItem('weft.draft-attachments.v1.session-a')).toContain('picked.jpg');

    rendered.rerender(<Composer {...rendered.props} sessionId="session-b" />);
    expect(screen.queryByRole('img', { name: 'picked.jpg' })).not.toBeInTheDocument();

    rendered.rerender(<Composer {...rendered.props} sessionId="session-a" />);
    expect(screen.getByRole('img', { name: 'picked.jpg' })).toBeInTheDocument();
  });

  it('stops and ignores speech input when the session changes', async () => {
    const user = userEvent.setup();
    let onSpeech: ((text: string, isFinal: boolean) => void) | undefined;
    speechState.supported = true;
    speechState.start.mockImplementation((callback) => {
      onSpeech = callback;
      speechState.listening = true;
    });
    const rendered = renderComposer();

    await user.click(screen.getByRole('button', { name: 'Start dictation' }));
    expect(speechState.start).toHaveBeenCalledTimes(1);
    speechState.stop.mockClear();

    rendered.rerender(<Composer {...rendered.props} sessionId="session-b" />);
    expect(speechState.stop).toHaveBeenCalledTimes(1);
    onSpeech?.('wrong session words', true);

    expect(screen.getByRole('textbox', { name: 'Message your Copilot session' })).toHaveValue('');
    expect(localStorage.getItem('weft.draft.v1.session-a')).toBeNull();
    expect(localStorage.getItem('weft.draft.v1.session-b')).toBeNull();
  });

  it('appends fresh speech phrases without duplicating committed text', async () => {
    const user = userEvent.setup();
    let onSpeech: ((text: string, isFinal: boolean) => void) | undefined;
    speechState.supported = true;
    speechState.start.mockImplementation((callback) => {
      onSpeech = callback;
      speechState.listening = true;
    });
    renderComposer();
    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

    await user.type(textbox, 'draft');
    await user.click(screen.getByRole('button', { name: 'Start dictation' }));
    act(() => onSpeech?.('hello', true));
    expect(textbox).toHaveValue('draft hello');
    act(() => onSpeech?.('world', false));
    expect(textbox).toHaveValue('draft hello world');
    act(() => onSpeech?.('world', true));
    expect(textbox).toHaveValue('draft hello world');
  });

  it('does not send a draft when a stop tap finishes after busy clears', async () => {
    const user = userEvent.setup();
    const onPrompt = vi.fn();
    const onInterrupt = vi.fn();
    const rendered = renderComposer({ busy: true, onPrompt, onInterrupt });
    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });
    await user.type(textbox, 'keep this draft');

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Stop generating' }));
    rendered.rerender(<Composer {...rendered.props} busy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(onPrompt).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('keep this draft');
  });

  it('keeps Vox reachable while a turn is running (#191)', () => {
    const onOpenVoiceMode = vi.fn();
    renderComposer({ busy: true, onOpenVoiceMode });

    // Stop, Queue and Steer own the row while busy, but the wave has to stay — otherwise the only
    // way into hands-free is to wait for the agent to finish.
    const wave = screen.getByRole('button', { name: 'Open Vox' });
    expect(wave).toBeEnabled();
    fireEvent.click(wave);
    expect(onOpenVoiceMode).toHaveBeenCalledTimes(1);
  });

  it('does not open Vox when a stop tap finishes after busy clears', () => {
    const onOpenVoiceMode = vi.fn();
    const rendered = renderComposer({ busy: true, onOpenVoiceMode });

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Stop generating' }));
    rendered.rerender(<Composer {...rendered.props} busy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Vox' }));

    expect(onOpenVoiceMode).not.toHaveBeenCalled();
  });

  it('does not queue a draft when a stop tap finishes after busy clears', async () => {
    const user = userEvent.setup();
    const onPrompt = vi.fn();
    const rendered = renderComposer({ busy: true, onPrompt });
    const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });
    await user.type(textbox, 'keep this draft');

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Stop generating' }));
    fireEvent.click(screen.getByRole('button', { name: 'Queue after current turn' }));

    expect(onPrompt).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('keep this draft');
    rendered.unmount();
  });

  describe('slash commands', () => {
    it('keeps a long slash-command list in its dedicated scroll region', async () => {
      const scrollIntoView = vi.fn();
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        value: scrollIntoView,
      });
      const user = userEvent.setup();
      renderComposer();
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/');

      const menu = screen.getByRole('listbox', { name: 'Slash command suggestions' });
      expect(menu).toHaveClass('slash-menu');
      expect(within(menu).getAllByRole('option').length).toBeGreaterThan(5);

      fireEvent.keyDown(textbox, { key: 'ArrowDown' });
      expect(scrollIntoView).toHaveBeenCalled();
    });

    it('treats slash-prefixed text as steering while busy', async () => {
      const user = userEvent.setup();
      const onPrompt = vi.fn();
      const onCommand = vi.fn();
      renderComposer({ busy: true, onPrompt, onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/plan focus only on the API');
      expect(screen.queryByRole('option')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Steer current turn' }));

      expect(onPrompt).toHaveBeenCalledWith('/plan focus only on the API', undefined);
      expect(onCommand).not.toHaveBeenCalled();
    });

    it('routes a whitelisted command to onCommand instead of onPrompt', async () => {
      const user = userEvent.setup();
      const onPrompt = vi.fn();
      const onCommand = vi.fn();
      renderComposer({ onPrompt, onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/rename My Session');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(onCommand).toHaveBeenCalledWith('rename', 'My Session');
      expect(onPrompt).not.toHaveBeenCalled();
      expect(textbox).toHaveValue('');
    });

    it('uses the same keyboard flow for command selection and required text input', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      renderComposer({ onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/ren');
      fireEvent.keyDown(textbox, { key: 'Enter' });
      expect(textbox).toHaveValue('/rename ');
      expect(screen.getByRole('listbox', { name: 'Arguments for /rename' })).toBeInTheDocument();

      await user.type(textbox, 'My Session');
      fireEvent.keyDown(textbox, { key: 'Enter' });

      expect(onCommand).toHaveBeenCalledWith('rename', 'My Session');
      expect(textbox).toHaveValue('');
    });

    it('offers the laptop model list for /model and keeps the current effort when supported', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      const onModelChange = vi.fn();
      const { container } = renderComposer({ onCommand, onModelChange, model: liveModels });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/mod');
      await user.click(screen.getByRole('option', { name: /\/model/i }));
      expect(textbox).toHaveValue('/model ');

      const modelMenu = screen.getByRole('listbox', { name: 'Arguments for /model' });
      expect(within(modelMenu).getAllByRole('option').map((option) => option.querySelector('.slash-command')?.textContent))
        .toEqual(['Auto', 'Claude Opus 5.5', 'GPT-6.1 Sol']);
      expect(within(modelMenu).getByText('Current model')).toBeInTheDocument();
      expect(container).not.toHaveTextContent('gpt-6.1-sol');

      await user.type(textbox, 'sol');
      await user.click(within(modelMenu).getByRole('option', { name: /GPT-6\.1 Sol/ }));

      expect(onModelChange).toHaveBeenCalledWith({ modelId: 'gpt-6.1-sol', reasoningEffort: 'high' });
      expect(onCommand).not.toHaveBeenCalled();
      expect(textbox).toHaveValue('');
    });

    it('uses the fallback model list before the laptop reports one, and sets effort by friendly name', async () => {
      const user = userEvent.setup();
      const onModelChange = vi.fn();
      renderComposer({ onModelChange });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/model Claude Opus 5.5');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onModelChange).toHaveBeenCalledWith({ modelId: 'claude-opus-5.5' });

      await user.type(textbox, '/effort Extra high');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onModelChange).toHaveBeenLastCalledWith({ reasoningEffort: 'xhigh' });
    });

    it('does not submit a curated option command with an unknown value', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      const onPrompt = vi.fn();
      renderComposer({ onCommand, onPrompt });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/model unavailable');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(onCommand).not.toHaveBeenCalled();
      expect(onPrompt).not.toHaveBeenCalled();
      expect(textbox).toHaveValue('/model unavailable');
    });

    it('allows optional text commands to run from the generic argument stage without text', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      renderComposer({ onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/compact ');
      await user.click(screen.getByRole('option', { name: /Optional focusOptional text/i }));

      expect(onCommand).toHaveBeenCalledWith('compact', undefined);
    });

    it('invokes a no-arg command with undefined input', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      renderComposer({ onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/review');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(onCommand).toHaveBeenCalledWith('review', undefined);
    });

    it('switches mode with /plan, /autopilot and /interactive instead of running a CLI command', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      const onModeChange = vi.fn();
      renderComposer({ onCommand, onModeChange });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/plan');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onModeChange).toHaveBeenCalledWith('plan');

      await user.type(textbox, '/interactive');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onModeChange).toHaveBeenCalledTimes(1);
      expect(onCommand).not.toHaveBeenCalled();
    });

    it('waits for a required argument before invoking', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      const onPrompt = vi.fn();
      renderComposer({ onCommand, onPrompt });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/rename');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(onCommand).not.toHaveBeenCalled();
      expect(onPrompt).not.toHaveBeenCalled();
      expect(textbox).toHaveValue('/rename');
    });

    it('sends an unknown /command as a normal prompt (legacy behavior)', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      const onPrompt = vi.fn();
      renderComposer({ onCommand, onPrompt });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/resume now');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(onPrompt).toHaveBeenCalledWith('/resume now', undefined);
      expect(onCommand).not.toHaveBeenCalled();
    });

    it('gates a destructive command behind a confirm sheet', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      renderComposer({ onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/clear');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onCommand).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Run /clear' }));
      expect(onCommand).toHaveBeenCalledWith('clear', undefined);
    });

    it('cancelling the confirm sheet keeps the draft and never invokes', async () => {
      const user = userEvent.setup();
      const onCommand = vi.fn();
      renderComposer({ onCommand });
      const textbox = screen.getByRole('textbox', { name: 'Message your Copilot session' });

      await user.type(textbox, '/allow-all');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(onCommand).not.toHaveBeenCalled();
      expect(textbox).toHaveValue('/allow-all');
    });
  });
});
