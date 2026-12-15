using System.Globalization;
using System.Windows;
using System.Windows.Data;

namespace AfkClient.App;

/// <summary>A choice shown as a row of chips: checked when the bound value equals the parameter; checking one sets it.</summary>
public sealed class EqualsConverter : IValueConverter
{
    public object Convert(object? value, Type t, object? parameter, CultureInfo c) => Equals(value?.ToString(), parameter?.ToString());
    public object ConvertBack(object? value, Type t, object? parameter, CultureInfo c) => value is true ? parameter?.ToString() ?? "" : Binding.DoNothing;
}

/// <summary>Visible when the value is true, or a non-empty string, or (with parameter "not") the opposite.</summary>
public sealed class ShowConverter : IValueConverter
{
    public object Convert(object? value, Type t, object? parameter, CultureInfo c)
    {
        bool on = value switch { bool b => b, string s => s.Length > 0, int i => i != 0, null => false, _ => true };
        if (parameter?.ToString() == "not") on = !on;
        return on ? Visibility.Visible : Visibility.Collapsed;
    }
    public object ConvertBack(object? value, Type t, object? parameter, CultureInfo c) => Binding.DoNothing;
}

/// <summary>Visible when the bound value equals the parameter (which page is open).</summary>
public sealed class MatchConverter : IValueConverter
{
    public object Convert(object? value, Type t, object? parameter, CultureInfo c) => Equals(value?.ToString(), parameter?.ToString()) ? Visibility.Visible : Visibility.Collapsed;
    public object ConvertBack(object? value, Type t, object? parameter, CultureInfo c) => Binding.DoNothing;
}

/// <summary>"auto" reads as "Auto"; versions as they are.</summary>
public sealed class VersionLabelConverter : IValueConverter
{
    public object Convert(object? value, Type t, object? parameter, CultureInfo c) => value?.ToString() == "auto" ? "Auto" : value?.ToString() ?? "";
    public object ConvertBack(object? value, Type t, object? parameter, CultureInfo c) => Binding.DoNothing;
}

/// <summary>A boolean that reads the other way round (for "Decline" beside "Accept").</summary>
public sealed class NotConverter : IValueConverter
{
    public object Convert(object? value, Type t, object? parameter, CultureInfo c) => value is not true;
    public object ConvertBack(object? value, Type t, object? parameter, CultureInfo c) => value is not true;
}
