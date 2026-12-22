import type { DriverAction, DriverResult } from '../../shared/types';
import type { ComputerDriver } from './types';

export class FixtureDriver implements ComputerDriver {
  readonly name = 'fixture' as const;
  private readonly actions: DriverAction[] = [];

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async run(action: DriverAction): Promise<DriverResult> {
    this.actions.push(action);
    let detail = `fixture: ${action.type}`;
    if (action.type === 'type') detail = `fixture: would type "${action.text.slice(0, 60)}"`;
    if (action.type === 'move') detail = `fixture: would move to ${Math.round(action.x)},${Math.round(action.y)}`;
    if (action.type === 'click') detail = 'fixture: would click';
    return { ok: true, detail, driver: 'fixture' };
  }

  get history(): DriverAction[] {
    return [...this.actions];
  }
}
