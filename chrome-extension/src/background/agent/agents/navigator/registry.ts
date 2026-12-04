import type { z } from 'zod';
import {
  type Action,
  buildToolDefinitions,
  buildToolValidators,
  NAVIGATOR_TOOL_FIELDS,
  type ToolDefinition,
} from '../../actions/builder';
import { COMMIT_DECIDING_TOOLS, REQUIRED_CLICK_TARGET_FIELD, REQUIRED_COMMITS_FIELD, type ActionSchema } from '../../actions/schemas';

/**
 * The tools of one task. The set is fixed when the registry is built (the executor's constructor) and never changes
 * again: every provider's prompt cache is keyed on a prefix that starts with the tool block, so a tool added or
 * dropped mid-task invalidates it for every later call, and a model that saw a tool in step 1 may still call it.
 */
export class NavigatorActionRegistry {
  private readonly actions: Readonly<Record<string, Action>>;
  private tools: ToolDefinition[] | null = null;
  private validators: Record<string, z.AnyZodObject> | null = null;

  constructor(actions: Action[]) {
    this.actions = Object.fromEntries(actions.map(action => [action.name(), action]));
  }

  getTools(): ToolDefinition[] {
    this.tools ??= buildToolDefinitions(this.modelSchemas(), NAVIGATOR_TOOL_FIELDS);
    return this.tools;
  }

  getValidators(): Record<string, z.AnyZodObject> {
    this.validators ??= buildToolValidators(this.modelSchemas(), NAVIGATOR_TOOL_FIELDS);
    return this.validators;
  }

  /**
   * Schemas as the model sees them: clicks and key presses must state what they commit, and a click names the control
   * it means (replays may omit both).
   */
  private modelSchemas(): ActionSchema[] {
    return this.getAllActions().map(({ schema }) => {
      let model = schema.schema;
      if (COMMIT_DECIDING_TOOLS.has(schema.name)) model = model.extend(REQUIRED_COMMITS_FIELD);
      if (schema.name === 'click_element') model = model.extend(REQUIRED_CLICK_TARGET_FIELD);
      return model === schema.schema ? schema : { ...schema, schema: model };
    });
  }

  getAction(name: string): Action | undefined {
    return this.actions[name];
  }

  getAllActions(): Action[] {
    return Object.values(this.actions);
  }
}
