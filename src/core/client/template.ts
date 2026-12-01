export function htmlTemplate(markup: string): () => DocumentFragment {
  let tpl: HTMLTemplateElement | null = null;
  return () => {
    if (!tpl) {
      tpl = document.createElement("template");
      tpl.innerHTML = markup;
    }
    return tpl.content.cloneNode(true) as DocumentFragment;
  };
}
