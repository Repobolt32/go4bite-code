export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      auth_throttle: {
        Row: {
          failures: number
          key: string
          locked_until: string | null
          updated_at: string
          window_started_at: string
        }
        Insert: {
          failures?: number
          key: string
          locked_until?: string | null
          updated_at?: string
          window_started_at?: string
        }
        Update: {
          failures?: number
          key?: string
          locked_until?: string | null
          updated_at?: string
          window_started_at?: string
        }
        Relationships: []
      }
      owner_totp: {
        Row: {
          confirmed_at: string | null
          created_at: string
          id: number
          last_used_step: number
          secret_encrypted: string
          updated_at: string
        }
        Insert: {
          confirmed_at?: string | null
          created_at?: string
          id?: number
          last_used_step?: number
          secret_encrypted: string
          updated_at?: string
        }
        Update: {
          confirmed_at?: string | null
          created_at?: string
          id?: number
          last_used_step?: number
          secret_encrypted?: string
          updated_at?: string
        }
        Relationships: []
      }
      owner_recovery_codes: {
        Row: {
          code_hash: string
          created_at: string
          id: string
          used_at: string | null
        }
        Insert: {
          code_hash: string
          created_at?: string
          id?: string
          used_at?: string | null
        }
        Update: {
          code_hash?: string
          created_at?: string
          id?: string
          used_at?: string | null
        }
        Relationships: []
      }
      admin_session_state: {
        Row: {
          id: string
          token_version: number
          updated_at: string
        }
        Insert: {
          id: string
          token_version?: number
          updated_at?: string
        }
        Update: {
          id?: string
          token_version?: number
          updated_at?: string
        }
        Relationships: []
      }
      addon_groups: {
        Row: {
          created_at: string
          id: string
          max_selections: number | null
          min_selections: number
          name: string
          petpooja_id: string | null
          restaurant_id: string | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          id?: string
          max_selections?: number | null
          min_selections?: number
          name: string
          petpooja_id?: string | null
          restaurant_id?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          max_selections?: number | null
          min_selections?: number
          name?: string
          petpooja_id?: string | null
          restaurant_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "addon_groups_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      addon_items: {
        Row: {
          addon_group_id: string | null
          created_at: string
          id: string
          is_available: boolean
          name: string
          petpooja_id: string | null
          price: number
          updated_at: string
        }
        Insert: {
          addon_group_id?: string | null
          created_at?: string
          id?: string
          is_available?: boolean
          name: string
          petpooja_id?: string | null
          price?: number
          updated_at?: string
        }
        Update: {
          addon_group_id?: string | null
          created_at?: string
          id?: string
          is_available?: boolean
          name?: string
          petpooja_id?: string | null
          price?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "addon_items_addon_group_id_fkey"
            columns: ["addon_group_id"]
            isOneToOne: false
            referencedRelation: "addon_groups"
            referencedColumns: ["id"]
          },
        ]
      }
      app_settings: {
        Row: {
          batching_enabled: boolean
          delivery_enabled: boolean | null
          delivery_fee_after_5_base: string
          delivery_fee_after_5_per_km: string
          delivery_fee_upto_2_km: string
          delivery_fee_upto_3_km: string
          delivery_fee_upto_5_km: string
          delivery_flat_upto_2_km: number
          delivery_per_km_above_2: number
          id: string
          max_delivery_radius: number | null
          peak_pay_amount: number
          peak_pay_enabled: boolean
          peak_pay_end: string | null
          peak_pay_start: string | null
          rating_display_threshold: number
          resto_lat: number | null
          resto_lng: number | null
          return_pay_enabled: boolean
          return_pay_per_km: number
          rider_base_flat_upto_2_km: number
          rider_base_per_km_above_2: number
          rider_pay_per_km: number
          rider_pay_up_to_2_km: number
          rider_pay_up_to_3_5_km: number
          updated_at: string | null
        }
        Insert: {
          batching_enabled?: boolean
          delivery_enabled?: boolean | null
          delivery_fee_after_5_base?: string
          delivery_fee_after_5_per_km?: string
          delivery_fee_upto_2_km?: string
          delivery_fee_upto_3_km?: string
          delivery_fee_upto_5_km?: string
          delivery_flat_upto_2_km?: number
          delivery_per_km_above_2?: number
          id?: string
          max_delivery_radius?: number | null
          peak_pay_amount?: number
          peak_pay_enabled?: boolean
          peak_pay_end?: string | null
          peak_pay_start?: string | null
          rating_display_threshold?: number
          resto_lat?: number | null
          resto_lng?: number | null
          return_pay_enabled?: boolean
          return_pay_per_km?: number
          rider_base_flat_upto_2_km?: number
          rider_base_per_km_above_2?: number
          rider_pay_per_km?: number
          rider_pay_up_to_2_km?: number
          rider_pay_up_to_3_5_km?: number
          updated_at?: string | null
        }
        Update: {
          batching_enabled?: boolean
          delivery_enabled?: boolean | null
          delivery_fee_after_5_base?: string
          delivery_fee_after_5_per_km?: string
          delivery_fee_upto_2_km?: string
          delivery_fee_upto_3_km?: string
          delivery_fee_upto_5_km?: string
          delivery_flat_upto_2_km?: number
          delivery_per_km_above_2?: number
          id?: string
          max_delivery_radius?: number | null
          peak_pay_amount?: number
          peak_pay_enabled?: boolean
          peak_pay_end?: string | null
          peak_pay_start?: string | null
          rating_display_threshold?: number
          resto_lat?: number | null
          resto_lng?: number | null
          return_pay_enabled?: boolean
          return_pay_per_km?: number
          rider_base_flat_upto_2_km?: number
          rider_base_per_km_above_2?: number
          rider_pay_per_km?: number
          rider_pay_up_to_2_km?: number
          rider_pay_up_to_3_5_km?: number
          updated_at?: string | null
        }
        Relationships: []
      }
      attributes: {
        Row: {
          color: string
          created_at: string
          id: string
          name: string
        }
        Insert: {
          color: string
          created_at?: string
          id?: string
          name: string
        }
        Update: {
          color?: string
          created_at?: string
          id?: string
          name?: string
        }
        Relationships: []
      }
      batches: {
        Row: {
          completed_at: string | null
          created_at: string
          created_by: string | null
          id: string
          order_ids: string[]
          rider_id: string | null
          rider_phone: string | null
          started_at: string | null
          status: string | null
          stop_order: Json
          tracking_url: string | null
          trip_dead_miles: number | null
          trip_distance_km: number | null
        }
        Insert: {
          completed_at?: string | null
          created_at?: string
          created_by?: string | null
          id?: string
          order_ids?: string[]
          rider_id?: string | null
          rider_phone?: string | null
          started_at?: string | null
          status?: string | null
          stop_order?: Json
          tracking_url?: string | null
          trip_dead_miles?: number | null
          trip_distance_km?: number | null
        }
        Update: {
          completed_at?: string | null
          created_at?: string
          created_by?: string | null
          id?: string
          order_ids?: string[]
          rider_id?: string | null
          rider_phone?: string | null
          started_at?: string | null
          status?: string | null
          stop_order?: Json
          tracking_url?: string | null
          trip_dead_miles?: number | null
          trip_distance_km?: number | null
        }
        Relationships: []
      }
      batch_hold_offer_alerts: {
        Row: {
          alerted_at: string
          candidate_order_id: string
          active_order_id: string
          rider_id: string
        }
        Insert: {
          alerted_at?: string
          candidate_order_id: string
          active_order_id: string
          rider_id: string
        }
        Update: {
          alerted_at?: string
          candidate_order_id?: string
          active_order_id?: string
          rider_id?: string
        }
        Relationships: []
      }
      batch_holds: {
        Row: {
          id: string
          batch_id: string
          rider_id: string
          active_order_id: string
          candidate_order_id: string
          first_order_id: string
          second_order_id: string
          started_at: string
          expires_at: string
          resolved_at: string | null
          outcome: string | null
          cancelled_order_id: string | null
          active_snapshot: Json
          candidate_snapshot: Json
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          batch_id: string
          rider_id: string
          active_order_id: string
          candidate_order_id: string
          first_order_id: string
          second_order_id: string
          started_at?: string
          expires_at: string
          resolved_at?: string | null
          outcome?: string | null
          cancelled_order_id?: string | null
          active_snapshot: Json
          candidate_snapshot: Json
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          batch_id?: string
          rider_id?: string
          active_order_id?: string
          candidate_order_id?: string
          first_order_id?: string
          second_order_id?: string
          started_at?: string
          expires_at?: string
          resolved_at?: string | null
          outcome?: string | null
          cancelled_order_id?: string | null
          active_snapshot?: Json
          candidate_snapshot?: Json
          created_at?: string
          updated_at?: string
        }
        Relationships: []
      }
      categories: {
        Row: {
          created_at: string | null
          display_order: number | null
          id: string
          is_active: boolean | null
          name: string
        }
        Insert: {
          created_at?: string | null
          display_order?: number | null
          id?: string
          is_active?: boolean | null
          name: string
        }
        Update: {
          created_at?: string | null
          display_order?: number | null
          id?: string
          is_active?: boolean | null
          name?: string
        }
        Relationships: []
      }
      cron_heartbeats: {
        Row: {
          last_detail: string | null
          last_run_at: string
          last_status: string
          name: string
          updated_at: string
        }
        Insert: {
          last_detail?: string | null
          last_run_at?: string
          last_status: string
          name: string
          updated_at?: string
        }
        Update: {
          last_detail?: string | null
          last_run_at?: string
          last_status?: string
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
      customers: {
        Row: {
          address: string | null
          created_at: string | null
          id: string
          name: string | null
          phone: string
          total_orders: number | null
          updated_at: string | null
        }
        Insert: {
          address?: string | null
          created_at?: string | null
          id?: string
          name?: string | null
          phone: string
          total_orders?: number | null
          updated_at?: string | null
        }
        Update: {
          address?: string | null
          created_at?: string | null
          id?: string
          name?: string | null
          phone?: string
          total_orders?: number | null
          updated_at?: string | null
        }
        Relationships: []
      }
      delivery_assignments: {
        Row: {
          assigned_at: string
          delivered_at: string | null
          id: string
          order_id: string | null
          picked_at: string | null
          rider_id: string | null
          status: string
        }
        Insert: {
          assigned_at?: string
          delivered_at?: string | null
          id?: string
          order_id?: string | null
          picked_at?: string | null
          rider_id?: string | null
          status?: string
        }
        Update: {
          assigned_at?: string
          delivered_at?: string | null
          id?: string
          order_id?: string | null
          picked_at?: string | null
          rider_id?: string | null
          status?: string
        }
        Relationships: []
      }
      dish_ratings: {
        Row: {
          comment: string | null
          created_at: string
          id: string
          menu_item_id: string | null
          order_id: string
          rating: number
        }
        Insert: {
          comment?: string | null
          created_at?: string
          id?: string
          menu_item_id?: string | null
          order_id: string
          rating: number
        }
        Update: {
          comment?: string | null
          created_at?: string
          id?: string
          menu_item_id?: string | null
          order_id?: string
          rating?: number
        }
        Relationships: [
          {
            foreignKeyName: "dish_ratings_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dish_ratings_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      items: {
        Row: {
          category_id: string | null
          created_at: string
          description: string | null
          id: string
          image_url: string | null
          is_available: boolean
          name: string
          petpooja_id: string | null
          price: number
          sort_order: number
          updated_at: string
        }
        Insert: {
          category_id?: string | null
          created_at?: string
          description?: string | null
          id?: string
          image_url?: string | null
          is_available?: boolean
          name: string
          petpooja_id?: string | null
          price: number
          sort_order?: number
          updated_at?: string
        }
        Update: {
          category_id?: string | null
          created_at?: string
          description?: string | null
          id?: string
          image_url?: string | null
          is_available?: boolean
          name?: string
          petpooja_id?: string | null
          price?: number
          sort_order?: number
          updated_at?: string
        }
        Relationships: []
      }
      menu_items: {
        Row: {
          category?: string
          category_id: string | null
          created_at: string | null
          description: string | null
          id: string
          image_url: string | null
          is_available: boolean | null
          is_veg: boolean | null
          name: string
          price: number
          tags: Json | null
          updated_at: string | null
        }
        Insert: {
          category?: string
          category_id?: string | null
          created_at?: string | null
          description?: string | null
          id?: string
          image_url?: string | null
          is_available?: boolean | null
          is_veg?: boolean | null
          name: string
          price: number
          tags?: Json | null
          updated_at?: string | null
        }
        Update: {
          category?: string
          category_id?: string | null
          created_at?: string | null
          description?: string | null
          id?: string
          image_url?: string | null
          is_available?: boolean | null
          is_veg?: boolean | null
          name?: string
          price?: number
          tags?: Json | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "menu_items_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      order_items: {
        Row: {
          created_at: string | null
          id: string
          menu_item_id: string | null
          order_id: string | null
          price_at_order: number
          quantity: number
        }
        Insert: {
          created_at?: string | null
          id?: string
          menu_item_id?: string | null
          order_id?: string | null
          price_at_order: number
          quantity: number
        }
        Update: {
          created_at?: string | null
          id?: string
          menu_item_id?: string | null
          order_id?: string | null
          price_at_order?: number
          quantity?: number
        }
        Relationships: [
          {
            foreignKeyName: "order_items_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      offers: {
        Row: {
          active: boolean
          config: Json
          created_at: string | null
          end_time: string | null
          id: string
          label: string | null
          start_time: string | null
          type: string
          updated_at: string | null
        }
        Insert: {
          active?: boolean
          config?: Json
          created_at?: string | null
          end_time?: string | null
          id?: string
          label?: string | null
          start_time?: string | null
          type: string
          updated_at?: string | null
        }
        Update: {
          active?: boolean
          config?: Json
          created_at?: string | null
          end_time?: string | null
          id?: string
          label?: string | null
          start_time?: string | null
          type?: string
          updated_at?: string | null
        }
        Relationships: []
      }
      order_pickup_otps: {
        Row: {
          attempts: number
          created_at: string
          expires_at: string
          locked_until: string | null
          order_id: string
          otp_code: string
          otp_code_enc: string | null
          updated_at: string
        }
        Insert: {
          attempts?: number
          created_at?: string
          expires_at: string
          locked_until?: string | null
          order_id: string
          otp_code: string
          otp_code_enc?: string | null
          updated_at?: string
        }
        Update: {
          attempts?: number
          created_at?: string
          expires_at?: string
          locked_until?: string | null
          order_id?: string
          otp_code?: string
          otp_code_enc?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_pickup_otps_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      order_returns: {
        Row: {
          batch_id: string | null
          confirmed_at: string | null
          confirmed_by: string | null
          created_at: string
          evidence_url: string | null
          force_close_reason: string | null
          force_closed_at: string | null
          handed_back_at: string | null
          id: string
          notes: string | null
          order_id: string
          penalty_applied_at: string | null
          penalty_applied_settlement_id: string | null
          penalty_amount: number
          penalty_reserved_settlement_id: string | null
          penalty_reason: string | null
          restaurant_id: string | null
          return_leg_earning: number
          rider_id: string
          status: string
        }
        Insert: {
          batch_id?: string | null
          confirmed_at?: string | null
          confirmed_by?: string | null
          created_at?: string
          evidence_url?: string | null
          force_close_reason?: string | null
          force_closed_at?: string | null
          handed_back_at?: string | null
          id?: string
          notes?: string | null
          order_id: string
          penalty_applied_at?: string | null
          penalty_applied_settlement_id?: string | null
          penalty_amount?: number
          penalty_reserved_settlement_id?: string | null
          penalty_reason?: string | null
          restaurant_id?: string | null
          return_leg_earning?: number
          rider_id: string
          status?: string
        }
        Update: {
          batch_id?: string | null
          confirmed_at?: string | null
          confirmed_by?: string | null
          created_at?: string
          evidence_url?: string | null
          force_close_reason?: string | null
          force_closed_at?: string | null
          handed_back_at?: string | null
          id?: string
          notes?: string | null
          order_id?: string
          penalty_applied_at?: string | null
          penalty_applied_settlement_id?: string | null
          penalty_amount?: number
          penalty_reserved_settlement_id?: string | null
          penalty_reason?: string | null
          restaurant_id?: string | null
          return_leg_earning?: number
          rider_id?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_returns_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_returns_rider_id_fkey"
            columns: ["rider_id"]
            isOneToOne: false
            referencedRelation: "riders"
            referencedColumns: ["id"]
          },
        ]
      }
      // hand-appended: regenerate with supabase gen types when local stack available
      invoice_fy_counters: {
        Row: {
          invoice_fy: string
          last_serial: number
          updated_at: string
        }
        Insert: {
          invoice_fy: string
          last_serial?: number
          updated_at?: string
        }
        Update: {
          invoice_fy?: string
          last_serial?: number
          updated_at?: string
        }
        Relationships: []
      }
      order_return_otps: {
        Row: {
          attempts: number
          created_at: string
          expires_at: string | null
          locked_until: string | null
          order_id: string
          otp_code: string
          otp_code_enc: string | null
          updated_at: string
        }
        Insert: {
          attempts?: number
          created_at?: string
          expires_at?: string | null
          locked_until?: string | null
          order_id: string
          otp_code: string
          otp_code_enc?: string | null
          updated_at?: string
        }
        Update: {
          attempts?: number
          created_at?: string
          expires_at?: string | null
          locked_until?: string | null
          order_id?: string
          otp_code?: string
          otp_code_enc?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_return_otps_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          accepted_at: string | null
          applied_offers: Json | null
          batch_id: string | null
          batch_index: number | null
          created_at: string | null
          customer_name: string
          customer_phone: string
          delivered_at: string | null
          delivery_address: string
          delivery_coordinates: Json | null
          delivery_fee: number | null
          discount_amount: number | null
          distance_km: number | null
          duration_seconds: number | null
          eta_last_updated: string | null
          eta_minutes: number | null
          food_ready_at: string | null
          friendly_id: string | null
          id: string
          items: Json
          last_location_timestamp: string | null
          lat: number | null
          latest_lat: number | null
          latest_lng: number | null
          lng: number | null
          manual_dispatch: boolean | null
          manual_dispatch_note: string | null
          order_status: string | null
          paid_at: string | null
          payment_method: string
          payment_status: string | null
          pickup_issue_at: string | null
          prep_deadline: string | null
          razorpay_order_id: string | null
          razorpay_payment_id: string | null
          restaurant_id: string | null
          rider_accepted_at: string | null
          rider_base_pay: number | null
          rider_earning: number | null
          rider_peak_pay: number | null
          rider_return_pay: number | null
          rider_id: string | null
          rider_phone: string | null
          rider_started_at: string | null
          route_fetched_at: string | null
          route_polyline: string | null
          total_amount: number
          tracking_url: string | null
          updated_at: string | null
          cancelled_by: string | null
          cancel_reason: string | null
          customer_help_message: string | null
          refund_status: string | null
          deleted_at: string | null
          idempotency_key: string | null
          rapido_booked_at: string | null
          auto_completed_at: string | null
          awaiting_pickup_otp_at: string | null
          pickup_otp_verified_at: string | null
          delivery_override_at: string | null
          delivery_override_reason: string | null
          delivery_override_by: string | null
          delivery_code_required: boolean
          delivery_code_hash: string | null
          delivery_code_encrypted: string | null
          delivery_code_verified_at: string | null
          delivery_code_attempts: number
          delivery_code_locked_until: string | null
          whatsapp_opt_in: boolean
          whatsapp_opt_in_at: string | null
          cancellation_stage: number | null
          cancellation_refund_amount: number | null
          tax_amount: number
          tax_rate: number
          order_day: string | null
          invoice_number: string | null
          invoice_fy: string | null
          invoice_issued_at: string | null
          customer_arrival_at: string | null
          customer_arrival_lat: number | null
          customer_arrival_lng: number | null
          restaurant_arrived_at: string | null
          restaurant_arrival_lat: number | null
          restaurant_arrival_lng: number | null
          batching_suppressed_at: string | null
        }
        Insert: {
          accepted_at?: string | null
          applied_offers?: Json | null
          batch_id?: string | null
          batch_index?: number | null
          created_at?: string | null
          customer_name: string
          customer_phone: string
          delivered_at?: string | null
          delivery_address: string
          delivery_coordinates?: Json | null
          delivery_fee?: number | null
          discount_amount?: number | null
          distance_km?: number | null
          duration_seconds?: number | null
          eta_last_updated?: string | null
          eta_minutes?: number | null
          food_ready_at?: string | null
          friendly_id?: string | null
          id?: string
          items: Json
          last_location_timestamp?: string | null
          lat?: number | null
          latest_lat?: number | null
          latest_lng?: number | null
          lng?: number | null
          manual_dispatch?: boolean | null
          manual_dispatch_note?: string | null
          order_status?: string | null
          paid_at?: string | null
          payment_method: string
          payment_status?: string | null
          pickup_issue_at?: string | null
          prep_deadline?: string | null
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          restaurant_id?: string | null
          rider_accepted_at?: string | null
          rider_base_pay?: number | null
          rider_earning?: number | null
          rider_peak_pay?: number | null
          rider_return_pay?: number | null
          rider_id?: string | null
          rider_phone?: string | null
          rider_started_at?: string | null
          route_fetched_at?: string | null
          route_polyline?: string | null
          total_amount: number
          tracking_url?: string | null
          updated_at?: string | null
          cancelled_by?: string | null
          cancel_reason?: string | null
          customer_help_message?: string | null
          refund_status?: string | null
          deleted_at?: string | null
          idempotency_key?: string | null
          rapido_booked_at?: string | null
          auto_completed_at?: string | null
          awaiting_pickup_otp_at?: string | null
          pickup_otp_verified_at?: string | null
          delivery_override_at?: string | null
          delivery_override_reason?: string | null
          delivery_override_by?: string | null
          delivery_code_required?: boolean
          delivery_code_hash?: string | null
          delivery_code_encrypted?: string | null
          delivery_code_verified_at?: string | null
          delivery_code_attempts?: number
          delivery_code_locked_until?: string | null
          whatsapp_opt_in?: boolean
          whatsapp_opt_in_at?: string | null
          cancellation_stage?: number | null
          cancellation_refund_amount?: number | null
          tax_amount?: number
          tax_rate?: number
          order_day?: string | null
          invoice_number?: string | null
          invoice_fy?: string | null
          invoice_issued_at?: string | null
          customer_arrival_at?: string | null
          customer_arrival_lat?: number | null
          customer_arrival_lng?: number | null
          restaurant_arrived_at?: string | null
          restaurant_arrival_lat?: number | null
          restaurant_arrival_lng?: number | null
          batching_suppressed_at?: string | null
        }
        Update: {
          accepted_at?: string | null
          applied_offers?: Json | null
          batch_id?: string | null
          batch_index?: number | null
          created_at?: string | null
          customer_name?: string
          customer_phone?: string
          delivered_at?: string | null
          delivery_address?: string
          delivery_coordinates?: Json | null
          delivery_fee?: number | null
          discount_amount?: number | null
          distance_km?: number | null
          duration_seconds?: number | null
          eta_last_updated?: string | null
          eta_minutes?: number | null
          food_ready_at?: string | null
          friendly_id?: string | null
          id?: string
          items?: Json
          last_location_timestamp?: string | null
          lat?: number | null
          latest_lat?: number | null
          latest_lng?: number | null
          lng?: number | null
          manual_dispatch?: boolean | null
          manual_dispatch_note?: string | null
          order_status?: string | null
          paid_at?: string | null
          payment_method?: string
          payment_status?: string | null
          pickup_issue_at?: string | null
          prep_deadline?: string | null
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          restaurant_id?: string | null
          rider_accepted_at?: string | null
          rider_base_pay?: number | null
          rider_earning?: number | null
          rider_peak_pay?: number | null
          rider_return_pay?: number | null
          rider_id?: string | null
          rider_phone?: string | null
          rider_started_at?: string | null
          route_fetched_at?: string | null
          route_polyline?: string | null
          total_amount?: number
          tracking_url?: string | null
          updated_at?: string | null
          cancelled_by?: string | null
          cancel_reason?: string | null
          customer_help_message?: string | null
          refund_status?: string | null
          deleted_at?: string | null
          idempotency_key?: string | null
          rapido_booked_at?: string | null
          auto_completed_at?: string | null
          awaiting_pickup_otp_at?: string | null
          pickup_otp_verified_at?: string | null
          delivery_override_at?: string | null
          delivery_override_reason?: string | null
          delivery_override_by?: string | null
          delivery_code_required?: boolean
          delivery_code_hash?: string | null
          delivery_code_encrypted?: string | null
          delivery_code_verified_at?: string | null
          delivery_code_attempts?: number
          delivery_code_locked_until?: string | null
          whatsapp_opt_in?: boolean
          whatsapp_opt_in_at?: string | null
          cancellation_stage?: number | null
          cancellation_refund_amount?: number | null
          tax_amount?: number
          tax_rate?: number
          order_day?: string | null
          invoice_number?: string | null
          invoice_fy?: string | null
          invoice_issued_at?: string | null
          customer_arrival_at?: string | null
          customer_arrival_lat?: number | null
          customer_arrival_lng?: number | null
          restaurant_arrived_at?: string | null
          restaurant_arrival_lat?: number | null
          restaurant_arrival_lng?: number | null
          batching_suppressed_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "orders_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_rider_id_fkey"
            columns: ["rider_id"]
            isOneToOne: false
            referencedRelation: "riders"
            referencedColumns: ["id"]
          },
        ]
      }
      payments: {
        Row: {
          amount: number
          created_at: string
          id: string
          method: string
          order_id: string | null
          razorpay_order_id: string | null
          razorpay_payment_id: string | null
          razorpay_signature: string | null
          status: string
          updated_at: string
        }
        Insert: {
          amount: number
          created_at?: string
          id?: string
          method: string
          order_id?: string | null
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          razorpay_signature?: string | null
          status?: string
          updated_at?: string
        }
        Update: {
          amount?: number
          created_at?: string
          id?: string
          method?: string
          order_id?: string | null
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          razorpay_signature?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: []
      }
      restaurant_payment_settings: {
        Row: {
          razorpay_key_id: string | null
          razorpay_key_secret: string | null
          restaurant_id: string
          updated_at: string
          webhook_secret: string | null
        }
        Insert: {
          razorpay_key_id?: string | null
          razorpay_key_secret?: string | null
          restaurant_id: string
          updated_at?: string
          webhook_secret?: string | null
        }
        Update: {
          razorpay_key_id?: string | null
          razorpay_key_secret?: string | null
          restaurant_id?: string
          updated_at?: string
          webhook_secret?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "restaurant_payment_settings_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: true
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      restaurant_profile: {
        Row: {
          address: string | null
          bill_footer: string | null
          city: string | null
          email: string | null
          fssai_license: string | null
          gst_rate: number
          gstin: string | null
          iso_license: string | null
          tax_enabled: boolean
          name: string | null
          phone: string | null
          pincode: string | null
          restaurant_id: string
          state: string | null
          updated_at: string
          order_prefix: string
          visiting_card_address: string | null
        }
        Insert: {
          address?: string | null
          bill_footer?: string | null
          city?: string | null
          email?: string | null
          fssai_license?: string | null
          gst_rate?: number
          gstin?: string | null
          iso_license?: string | null
          tax_enabled?: boolean
          name?: string | null
          phone?: string | null
          pincode?: string | null
          restaurant_id: string
          state?: string | null
          updated_at?: string
          order_prefix?: string
          visiting_card_address?: string | null
        }
        Update: {
          address?: string | null
          bill_footer?: string | null
          city?: string | null
          email?: string | null
          fssai_license?: string | null
          gst_rate?: number
          gstin?: string | null
          iso_license?: string | null
          tax_enabled?: boolean
          name?: string | null
          phone?: string | null
          pincode?: string | null
          restaurant_id?: string
          state?: string | null
          updated_at?: string
          order_prefix?: string
          visiting_card_address?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "restaurant_profile_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: true
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      restaurant_settings: {
        Row: {
          auto_reject_minutes: number | null
          id: number
          online_status: boolean | null
          prep_time_minutes: number | null
          updated_at: string | null
          min_order_amount: number | null
          cancellation_fee: number | null
          open_time: string | null
          close_time: string | null
        }
        Insert: {
          auto_reject_minutes?: number | null
          id?: number
          online_status?: boolean | null
          prep_time_minutes?: number | null
          updated_at?: string | null
          min_order_amount?: number | null
          cancellation_fee?: number | null
          open_time?: string | null
          close_time?: string | null
        }
        Update: {
          auto_reject_minutes?: number | null
          id?: number
          online_status?: boolean | null
          prep_time_minutes?: number | null
          updated_at?: string | null
          min_order_amount?: number | null
          cancellation_fee?: number | null
          open_time?: string | null
          close_time?: string | null
        }
        Relationships: []
      }
      restaurants: {
        Row: {
          active: boolean | null
          address: string | null
          created_at: string
          id: string
          included_orders: number | null
          is_open: boolean
          latitude: number | null
          longitude: number | null
          name: string
          overage_rate: number | null
          phone: string | null
          plan_expiry: string | null
          plan_id: string | null
          restaurant_id: string | null
          updated_at: string
        }
        Insert: {
          active?: boolean | null
          address?: string | null
          created_at?: string
          id?: string
          included_orders?: number | null
          is_open?: boolean
          latitude?: number | null
          longitude?: number | null
          name: string
          overage_rate?: number | null
          phone?: string | null
          plan_expiry?: string | null
          plan_id?: string | null
          restaurant_id?: string | null
          updated_at?: string
        }
        Update: {
          active?: boolean | null
          address?: string | null
          created_at?: string
          id?: string
          included_orders?: number | null
          is_open?: boolean
          latitude?: number | null
          longitude?: number | null
          name?: string
          overage_rate?: number | null
          phone?: string | null
          plan_expiry?: string | null
          plan_id?: string | null
          restaurant_id?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      rider_locations: {
        Row: {
          created_at: string
          id: number
          lat: number
          lng: number
          location: Json
          rider_id: string
        }
        Insert: {
          created_at?: string
          id?: number
          lat: number
          lng: number
          location: Json
          rider_id: string
        }
        Update: {
          created_at?: string
          id?: number
          lat?: number
          lng?: number
          location?: Json
          rider_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "rider_locations_rider_id_fkey"
            columns: ["rider_id"]
            isOneToOne: false
            referencedRelation: "riders"
            referencedColumns: ["id"]
          },
        ]
      }
      push_subscriptions: {
        Row: {
          auth: string | null
          created_at: string
          error_count: number
          id: string
          last_error_at: string | null
          p256dh: string | null
          platform: string
          rider_id: string
          token: string
          updated_at: string
        }
        Insert: {
          auth?: string | null
          created_at?: string
          error_count?: number
          id?: string
          last_error_at?: string | null
          p256dh?: string | null
          platform: string
          rider_id: string
          token: string
          updated_at?: string
        }
        Update: {
          auth?: string | null
          created_at?: string
          error_count?: number
          id?: string
          last_error_at?: string | null
          p256dh?: string | null
          platform?: string
          rider_id?: string
          token?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "push_subscriptions_rider_id_fkey"
            columns: ["rider_id"]
            isOneToOne: false
            referencedRelation: "riders"
            referencedColumns: ["id"]
          },
        ]
      }
      riders: {
        Row: {
          created_at: string
          current_location: Json | null
          id: string
          is_active: boolean | null
          is_online: boolean | null
          location_updated_at: string | null
          name: string
          outstanding_penalty_debt: number
          password_hash: string
          penalty_count: number
          phone: string
          status: string | null
          total_deliveries: number | null
          total_earnings: number | null
          total_settled: number | null
          token_version: number
          username: string
        }
        Insert: {
          created_at?: string
          current_location?: Json | null
          id?: string
          is_active?: boolean | null
          is_online?: boolean | null
          location_updated_at?: string | null
          name: string
          outstanding_penalty_debt?: number
          password_hash: string
          penalty_count?: number
          phone: string
          status?: string | null
          total_deliveries?: number | null
          total_earnings?: number | null
          total_settled?: number | null
          token_version?: number
          username: string
        }
        Update: {
          created_at?: string
          current_location?: Json | null
          id?: string
          is_active?: boolean | null
          is_online?: boolean | null
          location_updated_at?: string | null
          name?: string
          outstanding_penalty_debt?: number
          password_hash?: string
          penalty_count?: number
          phone?: string
          status?: string | null
          total_deliveries?: number | null
          total_earnings?: number | null
          total_settled?: number | null
          token_version?: number
          username?: string
        }
        Relationships: []
      }
      rider_debt_movements: {
        Row: {
          amount: number
          balance_after: number
          client_request_id: string | null
          created_at: string
          id: string
          movement_type: string
          original_entry_id: string | null
          reason: string | null
          recorded_at: string
          recorded_by_role: string
          reference: string | null
          reference_id: string | null
          reference_kind: string | null
          rider_id: string
          settlement_id: string | null
        }
        Insert: {
          amount: number
          balance_after: number
          client_request_id?: string | null
          created_at?: string
          id?: string
          movement_type: string
          original_entry_id?: string | null
          reason?: string | null
          recorded_at?: string
          recorded_by_role?: string
          reference?: string | null
          reference_id?: string | null
          reference_kind?: string | null
          rider_id: string
          settlement_id?: string | null
        }
        Update: {
          amount?: number
          balance_after?: number
          client_request_id?: string | null
          created_at?: string
          id?: string
          movement_type?: string
          original_entry_id?: string | null
          reason?: string | null
          recorded_at?: string
          recorded_by_role?: string
          reference?: string | null
          reference_id?: string | null
          reference_kind?: string | null
          rider_id?: string
          settlement_id?: string | null
        }
        Relationships: []
      }
      rider_earnings: {
        Row: {
          amount: number | null
          base_pay: number | null
          batch_id: string | null
          components_known: boolean
          created_at: string
          earned_at: string | null
          id: string
          needs_review: boolean
          order_id: string | null
          order_return_id: string | null
          peak_pay: number | null
          restaurant_id: string | null
          return_pay: number | null
          review_reason: string | null
          rider_id: string
          source_id: string
          source_kind: string
        }
        Insert: {
          amount?: number | null
          base_pay?: number | null
          batch_id?: string | null
          components_known?: boolean
          created_at?: string
          earned_at?: string | null
          id?: string
          needs_review?: boolean
          order_id?: string | null
          order_return_id?: string | null
          peak_pay?: number | null
          restaurant_id?: string | null
          return_pay?: number | null
          review_reason?: string | null
          rider_id: string
          source_id: string
          source_kind: string
        }
        Update: {
          amount?: number | null
          base_pay?: number | null
          batch_id?: string | null
          components_known?: boolean
          created_at?: string
          earned_at?: string | null
          id?: string
          needs_review?: boolean
          order_id?: string | null
          order_return_id?: string | null
          peak_pay?: number | null
          restaurant_id?: string | null
          return_pay?: number | null
          review_reason?: string | null
          rider_id?: string
          source_id?: string
          source_kind?: string
        }
        Relationships: []
      }
      rider_payments: {
        Row: {
          amount: number
          confirmed_at: string
          confirmed_by: string | null
          created_at: string
          id: string
          rider_id: string
          settlement_id: string
        }
        Insert: {
          amount: number
          confirmed_at?: string
          confirmed_by?: string | null
          created_at?: string
          id?: string
          rider_id: string
          settlement_id: string
        }
        Update: {
          amount?: number
          confirmed_at?: string
          confirmed_by?: string | null
          created_at?: string
          id?: string
          rider_id?: string
          settlement_id?: string
        }
        Relationships: []
      }
      rider_settlement_cutover_runs: {
        Row: {
          discrepancy_count: number
          id: string
          ran_at: string
          rider_scope: string[] | null
          summary: Json
        }
        Insert: {
          discrepancy_count?: number
          id?: string
          ran_at?: string
          rider_scope?: string[] | null
          summary?: Json
        }
        Update: {
          discrepancy_count?: number
          id?: string
          ran_at?: string
          rider_scope?: string[] | null
          summary?: Json
        }
        Relationships: []
      }
      rider_settlement_allocations: {
        Row: {
          amount: number
          created_at: string
          earning_id: string | null
          id: string
          kind: string
          penalty_return_id: string | null
          settlement_id: string
        }
        Insert: {
          amount: number
          created_at?: string
          earning_id?: string | null
          id?: string
          kind: string
          penalty_return_id?: string | null
          settlement_id: string
        }
        Update: {
          amount?: number
          created_at?: string
          earning_id?: string | null
          id?: string
          kind?: string
          penalty_return_id?: string | null
          settlement_id?: string
        }
        Relationships: []
      }
      rider_settlement_requests: {
        Row: {
          cancelled_at: string | null
          cash_amount: number
          confirmed_at: string | null
          confirmed_by: string | null
          created_at: string
          debt_in: number
          debt_out: number
          debt_recovered: number
          debt_reserved: number | null
          earnings_total: number
          id: string
          legacy_settlement_id: string | null
          notes: string | null
          origin: string
          penalties_total: number
          restaurant_id: string | null
          rider_id: string
          status: string
          updated_at: string
        }
        Insert: {
          cancelled_at?: string | null
          cash_amount?: number
          confirmed_at?: string | null
          confirmed_by?: string | null
          created_at?: string
          debt_in?: number
          debt_out?: number
          debt_recovered?: number
          debt_reserved?: number | null
          earnings_total?: number
          id?: string
          legacy_settlement_id?: string | null
          notes?: string | null
          origin?: string
          penalties_total?: number
          restaurant_id?: string | null
          rider_id: string
          status?: string
          updated_at?: string
        }
        Update: {
          cancelled_at?: string | null
          cash_amount?: number
          confirmed_at?: string | null
          confirmed_by?: string | null
          created_at?: string
          debt_in?: number
          debt_out?: number
          debt_recovered?: number
          debt_reserved?: number | null
          earnings_total?: number
          id?: string
          legacy_settlement_id?: string | null
          notes?: string | null
          origin?: string
          penalties_total?: number
          restaurant_id?: string | null
          rider_id?: string
          status?: string
          updated_at?: string
        }
        Relationships: []
      }
      rider_settlements: {
        Row: {
          created_at: string
          delivered_base_pay: number
          delivered_peak_pay: number
          delivered_return_pay: number
          id: string
          notes: string | null
          rider_id: string
          settled_at: string
          total_amount: number
          total_bonus: number
          total_deliveries: number
          total_earnings: number
          week_end: string
          week_start: string
        }
        Insert: {
          created_at?: string
          delivered_base_pay?: number
          delivered_peak_pay?: number
          delivered_return_pay?: number
          id?: string
          notes?: string | null
          rider_id: string
          settled_at?: string
          total_amount?: number
          total_bonus?: number
          total_deliveries?: number
          total_earnings?: number
          week_end: string
          week_start: string
        }
        Update: {
          created_at?: string
          delivered_base_pay?: number
          delivered_peak_pay?: number
          delivered_return_pay?: number
          id?: string
          notes?: string | null
          rider_id?: string
          settled_at?: string
          total_amount?: number
          total_bonus?: number
          total_deliveries?: number
          total_earnings?: number
          week_end?: string
          week_start?: string
        }
        Relationships: []
      }
      taxes: {
        Row: {
          created_at: string
          id: string
          is_active: boolean
          name: string
          percentage: number
          restaurant_id: string | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          id?: string
          is_active?: boolean
          name: string
          percentage: number
          restaurant_id?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          is_active?: boolean
          name?: string
          percentage?: number
          restaurant_id?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "taxes_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      owner_credentials: {
        Row: {
          id: string
          password_hash: string
          updated_at: string
        }
        Insert: {
          id: string
          password_hash: string
          updated_at?: string
        }
        Update: {
          id?: string
          password_hash?: string
          updated_at?: string
        }
        Relationships: []
      }
      variations: {
        Row: {
          created_at: string
          id: string
          is_available: boolean
          item_id: string | null
          name: string
          petpooja_id: string | null
          price: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          id?: string
          is_available?: boolean
          item_id?: string | null
          name: string
          petpooja_id?: string | null
          price?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          is_available?: boolean
          item_id?: string | null
          name?: string
          petpooja_id?: string | null
          price?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "variations_item_id_fkey"
            columns: ["item_id"]
            isOneToOne: false
            referencedRelation: "items"
            referencedColumns: ["id"]
          },
        ]
      }
      webhook_events: {
        Row: {
          attempts: number
          event_id: string
          event_type: string
          last_error: string | null
          payload: Json | null
          processed_at: string | null
          received_at: string
          status: string
          updated_at: string
        }
        Insert: {
          attempts?: number
          event_id: string
          event_type: string
          last_error?: string | null
          payload?: Json | null
          processed_at?: string | null
          received_at?: string
          status?: string
          updated_at?: string
        }
        Update: {
          attempts?: number
          event_id?: string
          event_type?: string
          last_error?: string | null
          payload?: Json | null
          processed_at?: string | null
          received_at?: string
          status?: string
          updated_at?: string
        }
        Relationships: []
      }
      order_pickup_codes: {
        Row: {
          attempts: number
          closed_at: string | null
          closed_by: string | null
          closed_reason: string | null
          code_enc: string
          code_hash: string
          created_at: string
          locked_until: string | null
          order_id: string
          restaurant_id: string | null
        }
        Insert: {
          attempts?: number
          closed_at?: string | null
          closed_by?: string | null
          closed_reason?: string | null
          code_enc: string
          code_hash: string
          created_at?: string
          locked_until?: string | null
          order_id: string
          restaurant_id?: string | null
        }
        Update: {
          attempts?: number
          closed_at?: string | null
          closed_by?: string | null
          closed_reason?: string | null
          code_enc?: string
          code_hash?: string
          created_at?: string
          locked_until?: string | null
          order_id?: string
          restaurant_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "order_pickup_codes_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_pickup_codes_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      customer_unavailable_call_attempts: {
        Row: {
          id: string
          order_id: string
          rider_id: string
          sequence: number
          attempted_at: string
        }
        Insert: {
          id?: string
          order_id: string
          rider_id: string
          sequence: number
          attempted_at?: string
        }
        Update: {
          id?: string
          order_id?: string
          rider_id?: string
          sequence?: number
          attempted_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "customer_unavailable_call_attempts_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "customer_unavailable_call_attempts_rider_id_fkey"
            columns: ["rider_id"]
            isOneToOne: false
            referencedRelation: "riders"
            referencedColumns: ["id"]
          },
        ]
      }
      customer_unavailable_cases: {
        Row: {
          id: string
          order_id: string
          rider_id: string
          restaurant_id: string | null
          status: string
          outcome: string | null
          wait_started_at: string
          wait_expires_at: string
          declared_at: string | null
          resolved_at: string | null
          evidence_object_path: string | null
          evidence_content_type: string | null
          evidence_size: number | null
          evidence_uploaded_at: string | null
          evidence_uploaded_by: string | null
          evidence_purged_at: string | null
          dispute_status: string
          dispute_opened_at: string | null
          dispute_closed_at: string | null
          refund_amount: number | null
          return_id: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          order_id: string
          rider_id: string
          restaurant_id?: string | null
          status?: string
          outcome?: string | null
          wait_started_at?: string
          wait_expires_at: string
          declared_at?: string | null
          resolved_at?: string | null
          evidence_object_path?: string | null
          evidence_content_type?: string | null
          evidence_size?: number | null
          evidence_uploaded_at?: string | null
          evidence_uploaded_by?: string | null
          evidence_purged_at?: string | null
          dispute_status?: string
          dispute_opened_at?: string | null
          dispute_closed_at?: string | null
          refund_amount?: number | null
          return_id?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          order_id?: string
          rider_id?: string
          restaurant_id?: string | null
          status?: string
          outcome?: string | null
          wait_started_at?: string
          wait_expires_at?: string
          declared_at?: string | null
          resolved_at?: string | null
          evidence_object_path?: string | null
          evidence_content_type?: string | null
          evidence_size?: number | null
          evidence_uploaded_at?: string | null
          evidence_uploaded_by?: string | null
          evidence_purged_at?: string | null
          dispute_status?: string
          dispute_opened_at?: string | null
          dispute_closed_at?: string | null
          refund_amount?: number | null
          return_id?: string | null
          created_at?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "customer_unavailable_cases_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "customer_unavailable_cases_rider_id_fkey"
            columns: ["rider_id"]
            isOneToOne: false
            referencedRelation: "riders"
            referencedColumns: ["id"]
          },
        ]
      }
      whatsapp_outbox: {
        Row: {
          id: string
          order_id: string
          event_type: string
          status: string
          attempts: number
          next_attempt_at: string
          last_error: string | null
          provider_message_id: string | null
          created_at: string
          updated_at: string
          sent_at: string | null
        }
        Insert: {
          id?: string
          order_id: string
          event_type?: string
          status?: string
          attempts?: number
          next_attempt_at?: string
          last_error?: string | null
          provider_message_id?: string | null
          created_at?: string
          updated_at?: string
          sent_at?: string | null
        }
        Update: {
          id?: string
          order_id?: string
          event_type?: string
          status?: string
          attempts?: number
          next_attempt_at?: string
          last_error?: string | null
          provider_message_id?: string | null
          created_at?: string
          updated_at?: string
          sent_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_outbox_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      recovery_otps: {
        Row: {
          id: string
          phone_local: string
          phone_e164: string
          code_hash: string
          attempts: number
          max_attempts: number
          expires_at: string
          consumed_at: string | null
          request_ip: string | null
          created_at: string
        }
        Insert: {
          id: string
          phone_local: string
          phone_e164: string
          code_hash: string
          attempts?: number
          max_attempts?: number
          expires_at: string
          consumed_at?: string | null
          request_ip?: string | null
          created_at?: string
        }
        Update: {
          id?: string
          phone_local?: string
          phone_e164?: string
          code_hash?: string
          attempts?: number
          max_attempts?: number
          expires_at?: string
          consumed_at?: string | null
          request_ip?: string | null
          created_at?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      accept_second_order_batch_hold: {
        Args: Record<string, unknown>
        Returns: {
          accepted: boolean
          batch_id: string | null
          order_ids: string[] | null
          stop_order: Json
          reason: string | null
          hold_id: string | null
          hold_expires_at: string | null
          hold_outcome: string | null
        }[]
      }
      record_restaurant_arrival: {
        Args: {
          p_order_id: string
          p_rider_id: string
        }
        Returns: {
          result: string
          reason: string | null
          arrived_at: string | null
          arrival_lat: number | null
          arrival_lng: number | null
        }[]
      }
      resolve_expired_batch_holds: {
        Args: {
          p_limit?: number
        }
        Returns: number
      }
      allocate_order_invoice_number: {
        Args: {
          p_order_id: string
        }
        Returns: {
          invoice_number: string
          invoice_fy: string
        }[]
      }
      enqueue_whatsapp_confirmation: {
        Args: {
          p_order_id: string
          p_event_type?: string
        }
        Returns: undefined
      }
      claim_whatsapp_outbox: {
        Args: {
          p_limit?: number
        }
        Returns: {
          id: string
          order_id: string
          event_type: string
          status: string
          attempts: number
          next_attempt_at: string
          last_error: string | null
          provider_message_id: string | null
          created_at: string
          updated_at: string
          sent_at: string | null
        }[]
      }
      finish_whatsapp_outbox: {
        Args: {
          p_id: string
          p_status: string
          p_error?: string | null
          p_provider_message_id?: string | null
          p_next_attempt_at?: string | null
        }
        Returns: undefined
      }
      bump_admin_session_version: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      claim_webhook_event: {
        Args: {
          p_event_id: string
          p_event_type: string
          p_payload?: Json | null
        }
        Returns: string
      }
      finalize_webhook_event: {
        Args: {
          p_event_id: string
          p_last_error?: string | null
          p_status: string
        }
        Returns: boolean
      }
      accept_second_order_batch_v2: {
        Args: {
          p_rider_id: string
          p_active_order_id: string
          p_candidate_order_id: string
          p_first_order_id: string
          p_second_order_id: string
          p_first_base_pay: number
          p_first_return_pay: number
          p_second_base_pay: number
          p_second_return_pay: number
          p_expected_restaurant_id: string | null
          p_expected_active_status: string | null
          p_expected_active_distance_km: number | null
          p_expected_active_duration_seconds: number | null
          p_expected_active_lat: number | null
          p_expected_active_lng: number | null
          p_expected_active_prep_deadline: string | null
          p_expected_active_accepted_at: string | null
          p_expected_active_rider_accepted_at: string | null
          p_expected_active_created_at: string | null
          p_expected_active_eta_minutes: number | null
          p_expected_active_rider_earning: number | null
          p_expected_active_rider_peak_pay: number | null
          p_expected_candidate_status: string | null
          p_expected_candidate_distance_km: number | null
          p_expected_candidate_duration_seconds: number | null
          p_expected_candidate_lat: number | null
          p_expected_candidate_lng: number | null
          p_expected_candidate_prep_deadline: string | null
          p_expected_candidate_accepted_at: string | null
          p_expected_candidate_created_at: string | null
          p_expected_candidate_eta_minutes: number | null
          p_expected_candidate_rider_earning: number | null
          p_expected_candidate_rider_peak_pay: number | null
          p_expected_rider_location_lat: number | null
          p_expected_rider_location_lng: number | null
          p_expected_rider_location_updated_at: string | null
          p_expected_base_flat_up_to_2_km: number
          p_expected_base_per_km_above_2: number
          p_expected_return_pay_enabled: boolean
          p_expected_return_pay_per_km: number
          p_expected_peak_pay_enabled: boolean
          p_expected_peak_pay_start: string | null
          p_expected_peak_pay_end: string | null
          p_expected_peak_pay_amount: number
          p_trip_distance_km?: number | null
        }
        Returns: {
          accepted: boolean
          batch_id: string | null
          order_ids: string[] | null
          stop_order: Json
          reason: string
        }[]
      }
      accept_second_order_batch_v3: {
        Args: {
          p_rider_id: string
          p_active_order_id: string
          p_candidate_order_id: string
          p_first_order_id: string
          p_second_order_id: string
          p_first_base_pay: number
          p_first_return_pay: number
          p_second_base_pay: number
          p_second_return_pay: number
          p_expected_restaurant_id: string | null
          p_expected_active_status: string | null
          p_expected_active_distance_km: number | null
          p_expected_active_duration_seconds: number | null
          p_expected_active_lat: number | null
          p_expected_active_lng: number | null
          p_expected_active_prep_deadline: string | null
          p_expected_active_accepted_at: string | null
          p_expected_active_rider_accepted_at: string | null
          p_expected_active_created_at: string | null
          p_expected_active_eta_minutes: number | null
          p_expected_active_rider_earning: number | null
          p_expected_active_rider_peak_pay: number | null
          p_expected_candidate_status: string | null
          p_expected_candidate_distance_km: number | null
          p_expected_candidate_duration_seconds: number | null
          p_expected_candidate_lat: number | null
          p_expected_candidate_lng: number | null
          p_expected_candidate_prep_deadline: string | null
          p_expected_candidate_accepted_at: string | null
          p_expected_candidate_created_at: string | null
          p_expected_candidate_eta_minutes: number | null
          p_expected_candidate_rider_earning: number | null
          p_expected_candidate_rider_peak_pay: number | null
          p_expected_rider_location_lat: number | null
          p_expected_rider_location_lng: number | null
          p_expected_rider_location_updated_at: string | null
          p_expected_base_flat_up_to_2_km: number
          p_expected_base_per_km_above_2: number
          p_expected_return_pay_enabled: boolean
          p_expected_return_pay_per_km: number
          p_expected_peak_pay_enabled: boolean
          p_expected_peak_pay_start: string | null
          p_expected_peak_pay_end: string | null
          p_expected_peak_pay_amount: number
          p_trip_distance_km?: number | null
          p_active_solo_metrics?: Json | null
          p_candidate_solo_metrics?: Json | null
        }
        Returns: {
          accepted: boolean
          batch_id: string | null
          order_ids: string[] | null
          stop_order: Json
          reason: string
        }[]
      }
      dispatch_order_pickup: {
        Args: {
          p_dispatched_by?: string
          p_order_id: string
        }
        Returns: {
          dispatched: boolean
          order_id: string
          reason: string
        }[]
      }
      dispatch_order_pickup_v2: {
        Args: {
          p_dispatched_by?: string
          p_solo_metrics?: Json | null
          p_order_id: string
        }
        Returns: {
          dispatched: boolean
          order_id: string
          reason: string
        }[]
      }
      cancel_order_batch_cleanup_v2: {
        Args: {
          p_order_id: string
          p_survivor_base_pay?: number | null
          p_survivor_duration_seconds?: number | null
          p_survivor_earning?: number | null
          p_survivor_eta_minutes?: number | null
          p_survivor_return_pay?: number | null
          p_expected_survivor_id?: string | null
          p_expected_survivor_status?: string | null
          p_expected_survivor_distance_km?: number | null
          p_expected_survivor_duration_seconds?: number | null
          p_expected_survivor_lat?: number | null
          p_expected_survivor_lng?: number | null
          p_expected_survivor_prep_deadline?: string | null
          p_expected_survivor_eta_minutes?: number | null
          p_expected_survivor_rider_earning?: number | null
          p_expected_survivor_rider_base_pay?: number | null
          p_expected_survivor_rider_return_pay?: number | null
          p_expected_survivor_rider_peak_pay?: number | null
          p_expected_base_flat_up_to_2_km?: number | null
          p_expected_base_per_km_above_2?: number | null
          p_expected_return_pay_enabled?: boolean | null
          p_expected_return_pay_per_km?: number | null
          p_expected_peak_pay_enabled?: boolean | null
          p_expected_peak_pay_start?: string | null
          p_expected_peak_pay_end?: string | null
          p_expected_peak_pay_amount?: number | null
        }
        Returns: {
          batch_deleted: boolean
          ok: boolean
          reason: string
          survivor_order_id: string | null
        }[]
      }
      normalize_invalid_prepickup_batch: {
        Args: {
          p_batch_id: string
          p_solo_metrics?: Json | null
          p_apply?: boolean | null
        }
        Returns: boolean
      }
      normalize_invalid_prepickup_batch_v2: {
        Args: {
          p_batch_id: string
          p_metrics?: Json | null
          p_apply?: boolean | null
        }
        Returns: {
          ok: boolean
          normalized: boolean
          reason: string
        }[]
      }
      report_pickup_issue_v2: {
        Args: {
          p_order_id: string
          p_rider_id: string
          p_survivor_base_pay?: number | null
          p_survivor_duration_seconds?: number | null
          p_survivor_earning?: number | null
          p_survivor_eta_minutes?: number | null
          p_survivor_return_pay?: number | null
          p_expected_survivor_id?: string | null
          p_expected_survivor_status?: string | null
          p_expected_survivor_distance_km?: number | null
          p_expected_survivor_duration_seconds?: number | null
          p_expected_survivor_lat?: number | null
          p_expected_survivor_lng?: number | null
          p_expected_survivor_prep_deadline?: string | null
          p_expected_survivor_eta_minutes?: number | null
          p_expected_survivor_rider_earning?: number | null
          p_expected_survivor_rider_base_pay?: number | null
          p_expected_survivor_rider_return_pay?: number | null
          p_expected_survivor_rider_peak_pay?: number | null
          p_expected_base_flat_up_to_2_km?: number | null
          p_expected_base_per_km_above_2?: number | null
          p_expected_return_pay_enabled?: boolean | null
          p_expected_return_pay_per_km?: number | null
          p_expected_peak_pay_enabled?: boolean | null
          p_expected_peak_pay_start?: string | null
          p_expected_peak_pay_end?: string | null
          p_expected_peak_pay_amount?: number | null
        }
        Returns: {
          batch_deleted: boolean
          ok: boolean
          reason: string
          released_order_id: string | null
          survivor_order_id: string | null
        }[]
      }
      record_pickup_code_failure: {
        Args: {
          p_lockout_seconds: number
          p_max_attempts: number
          p_order_id: string
        }
        Returns: {
          attempts: number
          locked_until: string | null
        }[]
      }
      verify_order_pickup_code: {
        Args: {
          p_order_id: string
          p_rider_id: string
        }
        Returns: {
          dispatched: boolean
          order_id: string
          reason: string
        }[]
      }
      verify_order_pickup_code_v2: {
        Args: {
          p_order_id: string
          p_rider_id: string
          p_solo_metrics?: Json | null
        }
        Returns: {
          dispatched: boolean
          order_id: string
          reason: string
        }[]
      }
      auto_complete_stuck_orders: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      auto_reject_expired_orders: { Args: never; Returns: undefined }
      attach_customer_unavailable_evidence: {
        Args: {
          p_order_id: string
          p_rider_id: string
          p_object_path: string
          p_content_type: string
          p_size: number
        }
        Returns: {
          result: string
          reason: string | null
          case_id: string
          evidence_object_path: string
          evidence_content_type: string
          evidence_size: number
          evidence_uploaded_at: string
          wait_expires_at: string
        }[]
      }
      declare_customer_unavailable: {
        Args: {
          p_order_id: string
          p_rider_id: string
          p_cancellation_fee: number
          p_return_leg_earning: number
        }
        Returns: {
          result: string
          reason: string | null
          order_id: string
          case_id: string
          case_status: string
          outcome: string | null
          declared_at: string | null
          resolved_at: string | null
          refund_amount: number
          payment_method: string | null
          payment_status: string | null
          cancelled_by: string | null
          cancellation_stage: number | null
          return_id: string | null
          return_leg_earning: number | null
          rider_earning: number | null
          rider_base_pay: number | null
          rider_return_pay: number | null
          rider_peak_pay: number | null
          batch_id: string | null
          should_refund: boolean
          should_dissolve_batch: boolean
        }[]
      }
      list_expired_customer_unavailable_evidence: {
        Args: {
          p_limit?: number
        }
        Returns: {
          case_id: string
          order_id: string
          evidence_object_path: string
          resolved_at: string | null
          dispute_closed_at: string | null
        }[]
      }
      mark_customer_unavailable_evidence_purged: {
        Args: {
          p_case_id: string
          p_expected_path: string
        }
        Returns: {
          purged: boolean
        }[]
      }
      record_customer_arrival: {
        Args: {
          p_order_id: string
          p_rider_id: string
        }
        Returns: {
          result: string
          reason: string | null
          arrival_at: string | null
          arrival_lat: number | null
          arrival_lng: number | null
        }[]
      }
      record_customer_call_attempt: {
        Args: {
          p_order_id: string
          p_rider_id: string
        }
        Returns: {
          result: string
          reason: string | null
          attempt_id: string
          sequence: number
          attempted_at: string
          attempt_count: number
        }[]
      }
      set_customer_unavailable_dispute: {
        Args: {
          p_order_id: string
          p_open: boolean
        }
        Returns: {
          result: string
          reason: string | null
          case_id: string
          dispute_status: string
          dispute_opened_at: string | null
          dispute_closed_at: string | null
        }[]
      }
      start_customer_unavailable_wait: {
        Args: {
          p_order_id: string
          p_rider_id: string
        }
        Returns: {
          result: string
          reason: string | null
          case_id: string
          status: string
          outcome: string | null
          wait_started_at: string
          wait_expires_at: string
          declared_at: string | null
          resolved_at: string | null
          alert_outbox_id: string | null
          alert_status: string | null
        }[]
      }
      db_now: { Args: Record<PropertyKey, never>; Returns: string }
      record_rider_location: {
        Args: {
          p_lat: number
          p_lng: number
          p_order_stamps?: Json
          p_rider_id: string
        }
        Returns: undefined
      }
      consume_auth_attempt: {
        Args: {
          p_key: string
          p_limit: number
          p_window_seconds: number
          p_lock_seconds: number
        }
        Returns: {
          allowed: boolean
          remaining: number
          retry_after_seconds: number
        }[]
      }
      clear_auth_attempts: {
        Args: {
          p_key: string
        }
        Returns: undefined
      }
      consume_totp_step: {
        Args: {
          p_step: number
        }
        Returns: boolean
      }
      verify_delivery_code: {
        Args: {
          p_order_id: string
          p_rider_id: string
          p_code_hash: string
        }
        Returns: {
          status: string
          attempts_remaining: number | null
          locked_until: string | null
        }[]
      }
      deliver_order: {
        Args: {
          p_order_id: string
          p_rider_earning: number
          p_rider_id: string
          p_override_reason?: string | null
          p_override_by?: string | null
        }
        Returns: undefined
      }
      cancel_rider_settlement: {
        Args: { p_settlement_id: string }
        Returns: Json
      }
      confirm_rider_settlement: {
        Args: { p_confirmed_by?: string | null; p_notes?: string | null; p_settlement_id: string }
        Returns: Json
      }
      get_rider_debt_history: {
        Args: { p_limit?: number; p_offset?: number; p_rider_id: string }
        Returns: Json
      }
      get_rider_earning_activity_summary: {
        Args: { p_end: string; p_rider_id: string; p_start: string }
        Returns: Json
      }
      get_rider_ledger_entries: {
        Args: { p_end?: string | null; p_limit?: number; p_offset?: number; p_rider_id: string; p_start?: string | null }
        Returns: Json
      }
      get_rider_payment_history: {
        Args: { p_limit?: number; p_offset?: number; p_rider_id: string }
        Returns: Json
      }
      get_rider_settlement_position: {
        Args: { p_rider_id: string }
        Returns: Json
      }
      get_rider_settlement_reconciliation: {
        Args: { p_rider_ids?: string[] | null }
        Returns: {
          category: string
          severity: string
          rider_id: string | null
          legacy_settlement_id: string | null
          source_kind: string | null
          source_id: string | null
          amount: number | null
          detail: Json
        }[]
      }
      run_rider_settlement_cutover: {
        Args: { p_rider_ids?: string[] | null }
        Returns: Json
      }
      get_rider_settlement_request_snapshot: {
        Args: { p_settlement_id: string }
        Returns: Json
      }
      list_rider_settlement_positions: {
        Args: { p_period_end: string; p_period_start: string }
        Returns: {
          rider_id: string
          rider_name: string
          rider_phone: string
          is_online: boolean | null
          period_deliveries: number
          period_base_pay: number | null
          period_return_pay: number | null
          period_peak_pay: number | null
          period_delivered_earnings: number
          period_cancelled_earnings: number
          period_return_leg_earnings: number
          period_earnings: number
          has_period_activity: boolean
          outstanding_earnings: number
          held_earnings: number
          unapplied_penalties: number
          debt_outstanding: number
          cash_payable: number
          can_reserve: boolean
          pending_settlement_id: string | null
          pending_cash: number | null
          pending_earnings: number | null
          pending_penalties: number | null
          pending_debt_in: number | null
          pending_debt_out: number | null
          pending_created_at: string | null
          pending_notes: string | null
          last_payment_amount: number | null
          last_payment_at: string | null
          period_confirmed_cash: number
        }[]
      }
      record_rider_debt_adjustment: {
        Args: {
          p_amount: number
          p_client_request_id?: string | null
          p_movement_type: string
          p_recorded_by_role?: string | null
          p_reason?: string | null
          p_reference?: string | null
          p_reference_id?: string | null
          p_reference_kind?: string | null
          p_rider_id: string
        }
        Returns: Json
      }
      reserve_rider_settlement: {
        Args: { p_notes?: string | null; p_rider_id: string }
        Returns: Json
      }
      settle_rider_week_with_penalties: {
        Args: {
          p_rider_id: string
          p_week_start: string
          p_week_end: string
          p_total_deliveries: number
          p_total_earnings: number
          p_total_bonus: number
          p_notes: string | null
          p_delivered_base_pay?: number
          p_delivered_return_pay?: number
          p_delivered_peak_pay?: number
        }
        Returns: Json
      }
      force_close_stale_returns: {
        Args: {
          p_timeout_minutes?: number
        }
        Returns: number
      }
      issue_recovery_otp: {
        Args: {
          p_id: string
          p_phone_local: string
          p_phone_e164: string
          p_code_hash: string
          p_request_ip: string | null
          p_ttl_seconds?: number
          p_max_attempts?: number
        }
        Returns: string
      }
      get_pending_recovery_otp: {
        Args: {
          p_phone_local: string
        }
        Returns: {
          id: string
          code_hash: string
          attempts: number
          max_attempts: number
          expires_at: string
        }[]
      }
      record_recovery_otp_failure: {
        Args: {
          p_id: string
        }
        Returns: undefined
      }
      consume_recovery_otp: {
        Args: {
          p_id: string
        }
        Returns: boolean
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

export interface AppSettingsFeePatch {
  delivery_flat_upto_2_km: number
  delivery_per_km_above_2: number
  rider_base_flat_upto_2_km: number
  rider_base_per_km_above_2: number
}

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const
