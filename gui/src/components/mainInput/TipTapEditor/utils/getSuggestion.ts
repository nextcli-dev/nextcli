import { Editor, ReactRenderer } from "@tiptap/react";
import {
  ContextProviderDescription,
  ContextSubmenuItem,
  ContextSubmenuItemWithProvider,
} from "core";
import { MutableRefObject } from "react";
import tippy from "tippy.js";
import { IIdeMessenger } from "../../../../context/IdeMessenger";
import { AppDispatch } from "../../../../redux/store";
import AtMentionDropdown from "../../AtMentionDropdown";
import { ComboBoxItem, ComboBoxItemType, ComboBoxSubAction } from "../../types";
import { TIPPY_DIV_ID } from "../TipTapEditor";
import { SlashCommand } from "../extensions/SlashCommand";

/**
 * `items` can pass `showLater` items that replace the ones it resolved
 * with: TipTap asks for items again only when the query changes.
 */
function getSuggestion(
  items: (
    props: { query: string },
    showLater: (items: ComboBoxItem[]) => void,
  ) => Promise<ComboBoxItem[]>,
  enterSubmenu: (editor: Editor, providerId: string) => void = (editor) => {},
  onClose: () => void = () => {},
  onOpen: () => void = () => {},
) {
  let component: any;
  let shownProps: any;
  // TipTap starts the dropdown as soon as `items` resolves, before anything
  // shown later can come back from the extension host
  const showLater = (later: ComboBoxItem[]) =>
    component?.updateProps({ ...shownProps, items: later, enterSubmenu });

  return {
    items: (props: { query: string }) => items(props, showLater),
    allowSpaces: true,
    render: () => {
      let popup: any;

      const onExit = () => {
        popup?.[0]?.destroy();
        component?.destroy();
        component = undefined;
        onClose();
      };

      return {
        onStart: (props: any) => {
          shownProps = props;
          component = new ReactRenderer(AtMentionDropdown, {
            props: { ...props, enterSubmenu, onClose: onExit },
            editor: props.editor,
          });

          if (!props.clientRect) {
            console.log("no client rect");
            return;
          }

          const container = document.getElementById(TIPPY_DIV_ID);

          if (!container) {
            console.log("no container");
            return;
          }

          popup = tippy("body", {
            getReferenceClientRect: props.clientRect,
            appendTo: () => container,
            content: component.element,
            showOnCreate: true,
            interactive: true,
            trigger: "manual",
            placement: "bottom-start",
            maxWidth: `${window.innerWidth - 24}px`,
          });

          onOpen();
        },

        onUpdate(props: any) {
          shownProps = props;
          component.updateProps({ ...props, enterSubmenu });

          if (!props.clientRect) {
            return;
          }

          popup[0].setProps({
            getReferenceClientRect: props.clientRect,
          });
        },

        onKeyDown(props: any) {
          if (props.event.key === "Escape") {
            popup[0].hide();

            return true;
          }

          return component.ref?.onKeyDown(props);
        },

        onExit,
      };
    },
  };
}

export function getContextProviderDropdownOptions(
  availableContextProvidersRef: MutableRefObject<ContextProviderDescription[]>,
  getSubmenuContextItemsRef: MutableRefObject<
    (
      providerTitle: string | undefined,
      query: string,
      waitForFiles?: boolean,
    ) => Promise<ContextSubmenuItemWithProvider[]>
  >,
  enterSubmenu: (editor: Editor, providerId: string) => void,
  onClose: () => void,
  onOpen: () => void,
  inSubmenu: MutableRefObject<string | undefined>,
  ideMessenger: IIdeMessenger,
) {
  const searchItems = async (
    query: string,
    waitForFiles = false,
  ): Promise<ComboBoxItem[]> => {
    if (inSubmenu.current) {
      const results = await getSubmenuContextItemsRef.current(
        inSubmenu.current,
        query,
        waitForFiles,
      );
      return results.map((result) => {
        return {
          ...result,
          label: result.title,
          type: inSubmenu.current as ComboBoxItemType,
          query: result.id,
        };
      });
    }

    const contextProviderMatches: ComboBoxItem[] =
      availableContextProvidersRef.current
        ?.filter(
          (provider) =>
            provider.title.toLowerCase().startsWith(query.toLowerCase()) ||
            provider.displayTitle.toLowerCase().startsWith(query.toLowerCase()),
        )
        .map((provider) => ({
          name: provider.displayTitle,
          description: provider.description,
          id: provider.title,
          title: provider.displayTitle,
          label: provider.displayTitle,
          renderInlineAs: provider.renderInlineAs,
          type: "contextProvider" as ComboBoxItemType,
          contextProvider: provider,
        }))
        .sort((c, _) => (c.id === "file" ? -1 : 1)) || [];

    if (contextProviderMatches.length) {
      contextProviderMatches.push({
        title: "Add more context providers",
        type: "action",
        action: () => {
          ideMessenger.post(
            "openUrl",
            "https://docs.nextcli.dev/customization/context-providers#built-in-context-providers",
          );
        },
        description: "",
      });
      return contextProviderMatches;
    }

    // No provider matches -> search all providers
    const results = await getSubmenuContextItemsRef.current(
      undefined,
      query,
      waitForFiles,
    );
    return results.map((result) => {
      return {
        ...result,
        label: result.title,
        type: result.providerTitle as ComboBoxItemType,
        query: result.id,
        icon: result.icon,
      };
    });
  };

  // TipTap shows each call's items when it resolves, so results for an
  // earlier query that arrive late would replace the newer ones
  let latest = Promise.resolve<ComboBoxItem[]>([]);
  const items = async (
    { query }: { query: string },
    showLater: (items: ComboBoxItem[]) => void,
  ) => {
    const own = searchItems(query);
    let request = own;
    latest = request;
    let result = await request;
    while (request !== latest) {
      request = latest;
      result = await request;
    }
    // Still loading, e.g. the host is listing the workspace's files: ask
    // once more for when it's done, unless the query has changed by then
    if (request === own && result.some((item) => item.id === "loading")) {
      void searchItems(query, true).then((later) => {
        if (latest === own) {
          showLater(later);
        }
      });
    }
    return result;
  };

  return getSuggestion(items, enterSubmenu, onClose, onOpen);
}

export function getSlashCommandDropdownOptions(
  availableSlashCommandsRef: MutableRefObject<ComboBoxItem[]>,
  onClose: () => void,
  onOpen: () => void,
  ideMessenger: IIdeMessenger,
  dispatch: AppDispatch,
  inputId: string,
) {
  const items = async ({ query }: { query: string }) => {
    const options = [...availableSlashCommandsRef.current];

    const filteredCommands =
      query.length > 0
        ? options.filter((slashCommand) => {
            const sc = slashCommand.title.toLowerCase();
            const iv = query.toLowerCase();
            return sc.startsWith(iv);
          })
        : options;

    const commandItems = (filteredCommands || []).map((provider) => ({
      name: provider.title,
      description: provider.description,
      id: provider.title,
      title: provider.title,
      label: provider.title,
      type: (provider.type ?? SlashCommand.name) as ComboBoxItemType,
      content: provider.content,
      action: provider.action,
    }));

    if (query.length === 0 && commandItems.length === 0) {
      commandItems.push({
        title: "Create a prompt",
        type: "action",
        action: () =>
          ideMessenger.request("config/addLocalWorkspaceBlock", {
            blockType: "prompts",
          }),
        description: "",
        name: "",
        id: "",
        label: "",
        content: "",
      });
    }

    return commandItems;
  };
  return getSuggestion(items, undefined, onClose, onOpen);
}
