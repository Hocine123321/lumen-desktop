import type { DriverAction, DriverResult } from '../../shared/types';

export interface ComputerDriver {
  readonly name: 'xdotool' | 'fixture';
  isAvailable(): Promise<boolean>;
  run(action: DriverAction): Promise<DriverResult>;
}
