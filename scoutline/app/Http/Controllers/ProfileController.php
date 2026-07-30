<?php

namespace App\Http\Controllers;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Hash;
use Illuminate\Validation\Rules\Password;

class ProfileController extends Controller
{
    // Handles the edit profile request. Redirects back as the form is shown in a drawer.
    public function edit()
    {
        return redirect()->back();
    }

    // Updates the authenticated user's profile information. 
    public function update(Request $request)
    {
        $user = $request->user();
        
        // validating the user's input.
        $validated = $request->validate([
            'name' => ['required', 'string', 'max:255'],
            'email' => ['required', 'string', 'email', 'max:255', 'unique:members,email,' . $user->id],
            'current_password' => ['required', 'current_password'],
            'password' => ['nullable', 'confirmed', Password::defaults()],
        ]);

        $user->name = $validated['name'];
        $user->email = $validated['email'];

        // If a new password is provided
        if (!empty($validated['password'])) {
            $user->password = Hash::make($validated['password']);
            $user->save();

            // Clear all database sessions for this user
            \DB::table('sessions')->where('user_id', $user->id)->delete();

            // Invalidate current session and regenerate token
            $request->session()->invalidate();
            $request->session()->regenerateToken();

            // Flash success message for the login page
            session()->flash('status', 'Your password has been changed successfully. Please log in with your new password.');

            // Return JSON redirect for the frontend AJAX handler
            return response()->json([
                'success' => true,
                'redirect' => '/login'
            ]);
        }

        // Save standard profile info updates (Name/Email) if password wasn't changed
        $user->save();

        return response()->json([
            'success' => true,
            'message' => 'Profile updated successfully!',
            'new_name' => $user->name,
            'new_email' => $user->email
        ]);
    }
}