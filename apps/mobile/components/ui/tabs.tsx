import { createContext, useContext } from "react";
import { Platform, Pressable, View, type PressableProps, type ViewProps } from "react-native";
import { TextClassContext } from "@/components/ui/text";
import { cn } from "@/lib/utils";

interface TabsContextValue {
  value: string;
  onValueChange: (value: string) => void;
}

const TabsContext = createContext<TabsContextValue>({
  value: "",
  onValueChange: () => {},
});

interface TabsProps extends ViewProps {
  value: string;
  onValueChange: (value: string) => void;
}

function Tabs({ className, value, onValueChange, ...props }: TabsProps) {
  return (
    <TabsContext.Provider value={{ value, onValueChange }}>
      <View className={cn("flex flex-col gap-2", className)} {...props} />
    </TabsContext.Provider>
  );
}

function TabsList({ className, ...props }: ViewProps) {
  return (
    <View
      accessibilityRole="tablist"
      className={cn(
        "bg-muted flex h-9 flex-row items-center justify-center rounded-lg p-[3px]",
        Platform.select({ web: "inline-flex w-fit", native: "mr-auto" }),
        className,
      )}
      {...props}
    />
  );
}

interface TabsTriggerProps extends PressableProps {
  value: string;
}

function TabsTrigger({ className, value, disabled, onPress, ...props }: TabsTriggerProps) {
  const ctx = useContext(TabsContext);
  const selected = ctx.value === value;
  return (
    <TextClassContext.Provider
      value={cn(
        "text-foreground dark:text-muted-foreground text-sm font-medium",
        selected && "dark:text-foreground",
      )}
    >
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected, disabled: !!disabled }}
        disabled={disabled}
        onPress={(event) => {
          ctx.onValueChange(value);
          onPress?.(event);
        }}
        className={cn(
          "flex h-[calc(100%-1px)] flex-row items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 shadow-none shadow-black/5",
          Platform.select({
            web: "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:outline-ring inline-flex cursor-default whitespace-nowrap transition-[color,box-shadow] focus-visible:outline-1 focus-visible:ring-[3px] disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0",
          }),
          disabled && "opacity-50",
          selected && "bg-background dark:border-foreground/10 dark:bg-input/30",
          className,
        )}
        {...props}
      />
    </TextClassContext.Provider>
  );
}

interface TabsContentProps extends ViewProps {
  value: string;
}

function TabsContent({ className, value, ...props }: TabsContentProps) {
  const ctx = useContext(TabsContext);
  if (ctx.value !== value) return null;
  return (
    <View
      className={cn(Platform.select({ web: "flex-1 outline-none" }), className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
