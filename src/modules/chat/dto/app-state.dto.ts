import { IsIn } from 'class-validator';

export const APP_STATES = ['foreground', 'background'] as const;
export type AppState = (typeof APP_STATES)[number];

/**
 * Body of the `appState` socket event. The app sends it when it moves to the
 * foreground or the background, and again after every connect. A socket that
 * never sends it counts as foreground.
 */
export class AppStateDto {
  @IsIn(APP_STATES)
  state: AppState;
}
