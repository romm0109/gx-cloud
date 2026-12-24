import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyField } from './ui';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CopyField', () => {
  it('renders a single-line value as a flex row with a small Copy button', () => {
    render(<CopyField value="gx_abc123" label="API key" />);
    const button = screen.getByRole('button', { name: /copy/i });
    expect(button).toHaveClass('btn', 'btn-sm');
    const row = button.parentElement!;
    expect(row).toHaveClass('row');
    expect(row).toContainElement(screen.getByLabelText('API key'));
    expect(button.parentElement?.style.position).not.toBe('absolute');
  });

  it('uses the single-line row for a one-line snippet even when marked multiline', () => {
    render(<CopyField multiline value="claude mcp add gx --key gx_…" label="Setup" />);
    const button = screen.getByRole('button', { name: /copy/i });
    expect(button).toHaveClass('btn-sm');
    expect(button.parentElement).toHaveClass('row');
    expect(screen.getByLabelText('Setup').tagName).toBe('PRE');
  });

  it('keeps a multiline snippet with the small button top-right', () => {
    render(<CopyField multiline value={'line one\nline two'} label="Config" />);
    const button = screen.getByRole('button', { name: /copy/i });
    expect(button).toHaveClass('btn-sm');
    expect(button.parentElement?.style.position).toBe('absolute');
    expect(screen.getByLabelText('Config').tagName).toBe('PRE');
  });

  it('disables the button and shows the hint when disabled', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    render(
      <CopyField
        multiline
        value="claude mcp add gx --key gx_…"
        label="Setup"
        disabled
        disabledHint="Create a key to fill in the command"
      />,
    );
    const button = screen.getByRole('button', { name: /copy/i });
    expect(button).toBeDisabled();
    const hint = screen.getByText('Create a key to fill in the command');
    expect(button).toHaveAttribute('aria-describedby', hint.id);
    await user.click(button);
    expect(write).not.toHaveBeenCalled();
  });

  it('does not show the hint when enabled', () => {
    render(<CopyField value="gx_abc" label="Key" disabledHint="Create a key to fill in the command" />);
    expect(screen.queryByText('Create a key to fill in the command')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy/i })).toBeEnabled();
  });

  it('writes the value to the clipboard when Copy is clicked', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    render(<CopyField value="gx_secret" label="API key" />);
    await user.click(screen.getByRole('button', { name: /copy/i }));
    expect(write).toHaveBeenCalledWith('gx_secret');
    expect(await screen.findByRole('button', { name: /copied/i })).toBeInTheDocument();
  });
});
