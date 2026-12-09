import {
  type FormEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import type { CredentialEntry, EntryContext } from "./secret-entry";
import { slotPolicy } from "./secrets";

const UNAVAILABLE = "This form is no longer open";

/** The isolated credential form. Native destroys its window once a save or
 * Cancel finishes, so the form only reports what native refused. */
export function SecretEntryForm({ entry }: { entry: CredentialEntry }) {
  const [context, setContext] = useState<EntryContext>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const clear = () => clearField(input);

  useEffect(() => {
    let mounted = true;
    entry.context().then(
      (next) => mounted && setContext(next),
      (reason) => mounted && setError(message(reason)),
    );
    return () => {
      mounted = false;
      clearField(input);
    };
  }, [entry]);

  // Without a context there is no token, but the form can still close itself.
  const cancel = () => {
    clear();
    void entry.cancel(context?.token).catch(() => undefined);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!context || busy) return;
    const value = new TextEncoder().encode(input.current?.value ?? "");
    // The page keeps no copy while native works on it.
    clear();
    setBusy(true);
    setError(undefined);
    try {
      await entry.submit(context.token, value);
    } catch (reason) {
      setError(message(reason));
    } finally {
      value.fill(0);
      setBusy(false);
      input.current?.focus();
    }
  };

  if (!context)
    return error ? (
      <div className="flex h-dvh flex-col gap-4 p-6">
        <p role="alert" className="m-0 text-body text-secondary">
          {error}
        </p>
        <div className="mt-auto flex justify-end">
          <Button onClick={cancel}>Close</Button>
        </div>
      </div>
    ) : null;
  const policy = slotPolicy(context.slot);
  return (
    <form className="flex h-dvh flex-col gap-4 p-6" onSubmit={save}>
      <div className="flex flex-col gap-1">
        <h1 className="m-0 text-body-lg">{context.plugin}</h1>
        <p className="m-0 text-body text-secondary">
          Sent only to {policy.origins.join(", ")}
        </p>
        <p className="m-0 text-body text-secondary">
          {policy.methods.length ? policy.methods.join(", ") : "Any method"}
          {" · "}
          {policy.pathPrefixes.length
            ? `Paths starting with ${policy.pathPrefixes.join(", ")}`
            : "Any path"}
          {" · "}
          <code>
            {policy.header}: {policy.scheme ? `${policy.scheme} ` : ""}…
          </code>
        </p>
      </div>
      <Field label={context.slot.label} error={error}>
        <Input
          ref={input}
          type="password"
          name="credential"
          autoComplete="new-password"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoFocus
        />
      </Field>
      <div className="mt-auto flex justify-end gap-2">
        <Button onClick={cancel}>Cancel</Button>
        <Button type="submit" variant="prominent" loading={busy}>
          {context.replace ? "Replace" : "Save"}
        </Button>
      </div>
    </form>
  );
}

function clearField(input: RefObject<HTMLInputElement | null>) {
  if (input.current) input.current.value = "";
}

function message(reason: unknown) {
  return typeof reason === "string" ? reason : UNAVAILABLE;
}
