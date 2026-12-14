// What main.ts needs from a layout (desktop.ts or mobile.ts).
import type { Hex } from '../../shared/hex.ts';
import type { Report } from './app.ts';

export interface Ui {
  start(): void;                                            // the map is up: show the layout
  onView(): void;                                           // a new view of the game arrived
  onClock(): void;                                          // speed or contact changed
  onSelection(): void;                                      // selection or pending order changed
  report(r: Report): void;                                  // a report or a notice
  tap(sx: number, sy: number, touch: boolean): void;        // a tap or left-click on the map
  secondary?(sx: number, sy: number, e: MouseEvent): void;  // right-click (desktop)
  hover?(h: Hex | null, civ: number): void;                 // the mouse over a hex (and a civilian, or -1)
  minHit?: number;                                          // finger-sized hit radius, px
  onInfo?(unit: number): void;                              // a unit's details arrived (MRK-52)
  onCompany?(): void;                                       // company, fire support or sandbox data arrived
  onPlan?(): void;                                          // the plan of the route waiting for Send arrived
  onMapTools?(): void;                                      // map tool answers arrived (layers, ruler, hex, marks)
  onCivilian?(): void;                                      // what is known of the civilian shown arrived (MRK-75)
}
